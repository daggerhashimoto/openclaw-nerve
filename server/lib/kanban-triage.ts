/**
 * Nerve Kanban auto-triage: rule-based assignee suggestion and duplicate detection.
 * @module
 *
 * Triage is opt-in per board: it runs only when the board config carries a
 * `triage` block. With no rules the assignment pass is a no-op, so enabling
 * the block never surprises an operator who only wanted duplicate labels.
 *
 * Rules are ordered; the first match wins. A rule is skipped when any of its
 * `not` guard patterns matches, which keeps polysemous words ("receipt" in a
 * delivery context, "cluster" in an admission cluster) from routing cards to
 * billing or compute owners. Wrapper prefixes written by task pipelines
 * ("Fix failing CI on repo#123: ...") are stripped before matching so the
 * inner topic, not the pipeline, decides the owner.
 */
import type { KanbanTask, TaskActor } from './kanban-store.js';

export interface TriageRule {
  /** Case-insensitive regex source tested against the wrapper-stripped title. */
  pattern: string;
  /** Any match here vetoes the rule for this title. */
  not?: string[];
  /** Target assignee in canonical form, e.g. `agent:ledger`. */
  assignee: TaskActor;
  /** Human-readable reason recorded in card feedback. */
  why?: string;
}

export interface KanbanTriageConfig {
  rules?: TriageRule[];
  autoAssignOnCreate?: boolean;
  sweepMaxPerRun?: number;
  duplicateLabels?: boolean;
}

export interface TriageDecision {
  assignee?: TaskActor;
  rule?: TriageRule;
  duplicateOf?: string;
  duplicateTitle?: string;
}

export interface SweepAssignment {
  id: string;
  title: string;
  to: TaskActor;
  rule: string;
}

export interface SweepDuplicate {
  id: string;
  title: string;
  of: string;
  ofTitle: string;
}

export interface SweepPlan {
  assignments: SweepAssignment[];
  duplicates: SweepDuplicate[];
  skippedRunning: number;
}

/** Statuses triage may touch. Anything with a live run or an end state is untouchable. */
const TRIAGE_STATUSES = new Set(['backlog', 'todo']);
const END_STATUSES = new Set(['done', 'cancelled']);
export const TRIAGE_LABEL = 'triage:auto';
export const duplicateLabel = (canonicalId: string): string => `triage:duplicate-of:${canonicalId}`;
export const TRIAGE_ACTOR: TaskActor = 'agent:nerve-triage';

const WRAPPER_PREFIXES = [
  /^fix failing ci on [^:]*:\s*/i,
  /^chronic cron failure after \d+ retries?:\s*/i,
  /^cron failure:\s*/i,
];

/** Remove known pipeline wrapper prefixes so routing sees the inner topic. */
export function stripWrappers(title: string): string {
  let t = title.trim();
  for (let round = 0; round < 3; round++) {
    let next = t;
    for (const p of WRAPPER_PREFIXES) next = next.replace(p, '');
    if (next === t) break;
    t = next.trim();
  }
  return t;
}

export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function ruleMatches(rule: TriageRule, text: string): boolean {
  if (!new RegExp(rule.pattern, 'i').test(text)) return false;
  return !(rule.not ?? []).some((guard) => new RegExp(guard, 'i').test(text));
}

/** First matching rule for a title, or undefined. */
export function matchRule(rules: readonly TriageRule[], text: string): TriageRule | undefined {
  const inner = stripWrappers(text);
  return rules.find((rule) => ruleMatches(rule, inner));
}

function isTriageable(task: KanbanTask): boolean {
  if (TRIAGE_STATUSES.has(task.status)) return true;
  return task.status.includes('triage') && !END_STATUSES.has(task.status);
}

function isEnded(task: KanbanTask): boolean {
  return END_STATUSES.has(task.status);
}

/**
 * The duplicate candidate for one task: another open task whose normalized
 * title is identical, preferring the earliest created as canonical.
 */
export function findDuplicateOf(task: KanbanTask, all: readonly KanbanTask[]): { id: string; title: string } | undefined {
  if (isEnded(task) || task.run?.status === 'running') return undefined;
  const norm = normalizeTitle(task.title);
  if (!norm) return undefined;
  const twins = all.filter((other) =>
    other.id !== task.id &&
    !isEnded(other) &&
    other.run?.status !== 'running' &&
    normalizeTitle(other.title) === norm,
  );
  if (twins.length === 0) return undefined;
  const canonical = [...twins, task].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
  if (canonical.id === task.id) return undefined;
  return { id: canonical.id, title: canonical.title };
}

/** One card's triage decision. Assignment only when the card has no assignee. */
export function triageTask(task: KanbanTask, all: readonly KanbanTask[], config: KanbanTriageConfig): TriageDecision {
  const decision: TriageDecision = {};
  if (!task.assignee && isTriageable(task) && task.run?.status !== 'running') {
    const rules = config.rules ?? [];
    const rule = matchRule(rules, task.title);
    if (rule) {
      decision.assignee = rule.assignee;
      decision.rule = rule;
    }
  }
  if (config.duplicateLabels !== false) {
    const dup = findDuplicateOf(task, all);
    if (dup) {
      decision.duplicateOf = dup.id;
      decision.duplicateTitle = dup.title;
    }
  }
  return decision;
}

/**
 * Plan a whole-board sweep. Deterministic and side-effect free: the caller
 * applies assignments and duplicate labels through the store and records
 * feedback, so a plan can be shown dry-run before any write.
 */
export function planSweep(tasks: readonly KanbanTask[], config: KanbanTriageConfig): SweepPlan {
  const open = tasks.filter((t) => !isEnded(t));
  const plan: SweepPlan = { assignments: [], duplicates: [], skippedRunning: 0 };
  const max = config.sweepMaxPerRun ?? 25;
  for (const task of open) {
    if (task.run?.status === 'running') {
      plan.skippedRunning++;
      continue;
    }
    if (!task.assignee && isTriageable(task)) {
      const rule = matchRule(config.rules ?? [], task.title);
      if (rule && plan.assignments.length < max) {
        plan.assignments.push({ id: task.id, title: task.title, to: rule.assignee, rule: rule.why ?? rule.pattern });
      }
    }
    if (config.duplicateLabels !== false) {
      const dup = findDuplicateOf(task, tasks);
      if (dup && plan.duplicates.length < max) {
        plan.duplicates.push({ id: task.id, title: task.title, of: dup.id, ofTitle: dup.title });
      }
    }
  }
  return plan;
}

/** Config accessor that tolerates boards saved before triage existed. */
export function triageConfigOf(config: unknown): KanbanTriageConfig | undefined {
  if (config == null || typeof config !== 'object') return undefined;
  const triage = (config as { triage?: unknown }).triage;
  if (triage == null || typeof triage !== 'object') return undefined;
  return triage as KanbanTriageConfig;
}
