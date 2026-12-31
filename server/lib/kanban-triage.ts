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
import { canonicalizeKanbanAssignee } from './kanban-assignee.js';

export interface TriageRule {
  /** Case-insensitive regex source tested against the wrapper-stripped title. */
  pattern: string;
  /** Any match here vetoes the rule for this title. */
  not?: string[];
  /** Target assignee in canonical form, e.g. `agent:ledger`, or `operator` to give the card to the operator. */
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
  /** Obsolete duplicate labels to remove in the same write, if any. */
  remove?: string[];
}

export interface SweepCleanup {
  id: string;
  title: string;
  remove: string[];
  /** Current canonical for this card, when it still names another card. */
  canonicalId?: string;
}

export interface SweepPlan {
  assignments: SweepAssignment[];
  duplicates: SweepDuplicate[];
  cleanups: SweepCleanup[];
  skippedRunning: number;
}

/** What the sweep last did with each duplicate label of a card. See {@link isDuplicateDismissed}. */
export type TriageLabelRecord = Record<string, 'added' | 'removed'>;

/** Statuses triage may touch. Anything with a live run or an end state is untouchable. */
const TRIAGE_STATUSES = new Set(['backlog', 'todo']);
const END_STATUSES = new Set(['done', 'cancelled']);
export const TRIAGE_LABEL = 'triage:auto';
export const DUPLICATE_LABEL_PREFIX = 'triage:duplicate-of:';
export const MAX_LABELS = 50;
export const duplicateLabel = (canonicalId: string): string => `${DUPLICATE_LABEL_PREFIX}${canonicalId}`;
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
  // Unicode-aware: keep letters and numbers from every script so non-Latin
  // titles neither collapse to an empty string nor collide across languages.
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

/** Upper bound on explicit repetition counts ({n,m}) accepted in a rule pattern. */
const MAX_REPETITION = 200;

/** Longest text a rule is matched against. The API accepts no longer title. */
const MAX_MATCH_TEXT = 500;

/** Most steps a pattern may take to fail on a text of that length: tens of milliseconds. */
const MAX_MATCH_STEPS = 10_000_000;

interface Quantifier {
  end: number;
  min: number;
  max: number;
}

function braceQuantifierAt(source: string, start: number): Quantifier | undefined {
  const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(start));
  if (!m) return undefined;
  const min = Number(m[1]);
  const max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2]);
  return { end: start + m[0].length, min, max: Math.max(min, max) };
}

/** The quantifier at `start`, with the `?` that makes it lazy. */
function quantifierAt(source: string, start: number): Quantifier | undefined {
  const ch = source[start];
  let q: Quantifier | undefined;
  if (ch === '*') q = { end: start + 1, min: 0, max: Infinity };
  else if (ch === '+') q = { end: start + 1, min: 1, max: Infinity };
  else if (ch === '?') q = { end: start + 1, min: 0, max: 1 };
  else if (ch === '{') q = braceQuantifierAt(source, start);
  if (q && source[q.end] === '?') q.end++;
  return q;
}

/** In how many ways a part of a pattern can match from one offset, and the steps to try them all. */
interface MatchCost {
  ways: number;
  steps: number;
}

interface PatternGroup {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  /** The engine never goes back into a lookaround that matched, so it counts as one way. */
  isLookaround: boolean;
  /** Inside a lookbehind, which the engine reads from its end to its start. */
  isBackward: boolean;
  /** Offsets a branch is tried from: all of the text for the pattern itself, one for a group in it. */
  entries: number;
  /** The branch being read. */
  branch: MatchCost;
  /** The literal the branch starts with, or '' for anything else. */
  lead: string;
  /** Finished branches, summed by lead. */
  branches: Map<string, MatchCost>;
}

function openGroup(entries: number, isLookaround = false, isBackward = false): PatternGroup {
  return {
    hasQuantifier: false,
    hasAlternation: false,
    isLookaround,
    isBackward,
    entries,
    branch: { ways: entries, steps: 0 },
    lead: '',
    branches: new Map(),
  };
}

function closeBranch(group: PatternGroup): void {
  const same = group.branches.get(group.lead) ?? { ways: 0, steps: 0 };
  group.branches.set(group.lead, {
    ways: same.ways + group.branch.ways,
    steps: same.steps + group.branch.steps + group.entries,
  });
  group.branch = { ways: group.entries, steps: 0 };
  group.lead = '';
}

/**
 * Branches that start with different literals exclude each other at any one
 * offset, so only the dearest lead counts, plus every branch with an open start.
 */
function closeGroup(group: PatternGroup): MatchCost {
  closeBranch(group);
  const cost = group.branches.get('') ?? { ways: 0, steps: 0 };
  const leads = [...group.branches].filter(([lead]) => lead !== '').map(([, branch]) => branch);
  const ways = cost.ways + Math.max(0, ...leads.map((branch) => branch.ways));
  const steps = cost.steps + Math.max(0, ...leads.map((branch) => branch.steps)) + leads.length * group.entries;
  return { ways: group.isLookaround ? 1 : ways, steps };
}

/** Add the next part to the branch: every way to get there tries every way through it. */
function append(group: PatternGroup, part: MatchCost, q?: Quantifier, literal = ''): void {
  const { branch, isBackward } = group;
  if (branch.steps === 0 && q?.min !== 0 && !isBackward) group.lead = literal;
  const repeats = q ? Math.min(q.max, MAX_MATCH_TEXT) : 0;
  const ways = part.ways * (q ? repeats - q.min + 1 : 1);
  // Read backward, this part comes first and what is before it runs once per way.
  if (isBackward) branch.steps *= ways;
  branch.steps += branch.ways * part.steps * (repeats + 1);
  branch.ways *= ways;
  if (q) group.hasQuantifier = true;
}

/**
 * Static check that a rule pattern cannot backtrack for long. Rules are operator
 * config evaluated synchronously on the server event loop, so nested repetition
 * (`(a+)+`), quantified alternation (`(a|a)+`) and huge repetition counts are
 * rejected. So is a flat pattern whose choices multiply past the step budget,
 * such as `.*.*!` or a long run of `a?`: one open wildcard fits, and two do when
 * the pattern starts with `^`. Compilation in try/catch alone does not stop this.
 */
export function isSafePattern(source: string): boolean {
  const groups: PatternGroup[] = [openGroup(MAX_MATCH_TEXT + 1)];
  let i = 0;
  while (i < source.length) {
    const group = groups[groups.length - 1];
    const ch = source[i];
    if (ch === '|') {
      group.hasAlternation = true;
      closeBranch(group);
      i++;
      continue;
    }
    if (ch === '(') {
      let isLookaround = false;
      let { isBackward } = group;
      i++;
      // Group prefixes such as (?:...), (?=...), (?<!...) and (?<name>...) use
      // `?` as syntax, not repetition, so skip the prefix instead of treating it
      // as a quantifier on the new group.
      if (source[i] === '?') {
        const prefix = /^\?(?::|<?[=!]|<[^>]*>)/.exec(source.slice(i));
        if (!prefix) return false;
        isLookaround = /[=!]$/.test(prefix[0]);
        if (isLookaround) isBackward = prefix[0].includes('<');
        i += prefix[0].length;
      }
      groups.push(openGroup(1, isLookaround, isBackward));
      continue;
    }
    if (ch === ')') {
      // The pattern itself is no group: a `)` with nothing open is a syntax error.
      if (groups.length === 1) return false;
      groups.pop();
      const parent = groups[groups.length - 1];
      const q = quantifierAt(source, i + 1);
      if (q && (group.hasQuantifier || group.hasAlternation || q.max > MAX_REPETITION)) return false;
      append(parent, closeGroup(group), q);
      parent.hasQuantifier ||= group.hasQuantifier;
      parent.hasAlternation ||= group.hasAlternation;
      i = q ? q.end : i + 1;
      continue;
    }

    let end = i + 1;
    let literal = '';
    let steps = 1;
    if (ch === '\\') {
      // A backreference compares as much text as its group matched.
      if (/[1-9k]/.test(source[end] ?? '')) steps = MAX_MATCH_TEXT;
      end++;
    } else if (ch === '[') {
      while (end < source.length && source[end] !== ']') end += source[end] === '\\' ? 2 : 1;
      end++;
    } else if (!'.^$'.includes(ch)) {
      literal = ch.toUpperCase();
    }
    const q = quantifierAt(source, end);
    if (q && source[end] === '{' && q.max > MAX_REPETITION) return false;
    const isFirst = group.branch.steps === 0;
    append(group, { ways: 1, steps }, q, literal);
    // Anchored: every offset but the first fails right here.
    if (ch === '^' && isFirst) group.branch.ways = 1;
    i = q ? q.end : end;
  }
  return groups.length === 1 && closeGroup(groups[0]).steps <= MAX_MATCH_STEPS;
}

/** True when every pattern in the rule compiles and passes the safety check. */
export function isValidTriagePatterns(pattern: unknown, not?: unknown): boolean {
  const ok = (src: unknown) => {
    // Config is operator data read back from disk: a wrong type is an invalid
    // rule, never an exception on the server event loop.
    if (typeof src !== 'string') return false;
    if (!isSafePattern(src)) return false;
    try { new RegExp(src, 'i'); } catch { return false; }
    return true;
  };
  return ok(pattern) && (not == null || (Array.isArray(not) && not.every(ok)));
}

const regexCache = new Map<string, RegExp | null>();

/** Compiled case-insensitive regex for a rule source, or undefined when invalid/unsafe. */
export function compilePattern(source: string): RegExp | undefined {
  const cached = regexCache.get(source);
  if (cached !== undefined) return cached ?? undefined;
  let compiled: RegExp | null = null;
  if (isValidTriagePatterns(source)) {
    try { compiled = new RegExp(source, 'i'); } catch { compiled = null; }
  }
  if (regexCache.size > 500) regexCache.clear();
  regexCache.set(source, compiled);
  return compiled ?? undefined;
}

function ruleMatches(rule: TriageRule, text: string): boolean {
  const pattern = compilePattern(rule.pattern);
  if (!pattern || !pattern.test(text)) return false;
  for (const guard of rule.not ?? []) {
    const re = compilePattern(guard);
    if (re && re.test(text)) return false;
  }
  return true;
}

/**
 * A board's rule list, whatever the stored config holds. Boards saved by hand or
 * by an older build can carry a non-array here; it means no rules, not a crash.
 */
export function rulesOf(value: unknown): TriageRule[] {
  if (!Array.isArray(value)) return [];
  return value.filter((rule): rule is TriageRule => {
    if (rule == null || typeof rule !== 'object' || Array.isArray(rule)) return false;
    const { pattern, assignee, not } = rule as Partial<TriageRule>;
    return typeof pattern === 'string' && typeof assignee === 'string'
      && (not == null || (Array.isArray(not) && not.every((guard) => typeof guard === 'string')));
  });
}

/** First matching rule for a title, or undefined. */
export function matchRule(rules: readonly TriageRule[], text: string): TriageRule | undefined {
  const inner = stripWrappers(text).slice(0, MAX_MATCH_TEXT);
  return rulesOf(rules).find((rule) => ruleMatches(rule, inner));
}

export function isTriageable(task: KanbanTask): boolean {
  return TRIAGE_STATUSES.has(task.status);
}

export function isEnded(task: KanbanTask): boolean {
  return END_STATUSES.has(task.status);
}

/**
 * The operator cleared the assignee triage had set: the marker stays behind on an
 * unassigned card, and triage leaves the card alone until the marker goes too.
 */
export function isAssignmentDismissed(task: KanbanTask): boolean {
  return !task.assignee && task.labels.includes(TRIAGE_LABEL);
}

/**
 * The operator took off the label that calls this card a duplicate of `canonicalId`. The sweep
 * records what it last did with a label, so a card that says otherwise was changed by somebody else,
 * and that choice stands.
 */
export function isDuplicateDismissed(task: KanbanTask, canonicalId: string): boolean {
  const label = duplicateLabel(canonicalId);
  return !task.labels.includes(label) && task.triageLabels?.[label] === 'added';
}

/**
 * Duplicate labels that name another card than the current canonical one, without those the
 * operator put back after the sweep had removed them.
 */
export function staleDuplicateLabels(task: KanbanTask, canonicalId?: string): string[] {
  const expected = canonicalId === undefined ? undefined : duplicateLabel(canonicalId);
  return task.labels.filter((label) =>
    label.startsWith(DUPLICATE_LABEL_PREFIX) && label !== expected && task.triageLabels?.[label] !== 'removed');
}

/** The card's label record after a sweep write that adds and removes these duplicate labels. */
export function recordTriageLabels(task: KanbanTask, added: readonly string[], removed: readonly string[]): TriageLabelRecord {
  return {
    ...task.triageLabels,
    ...Object.fromEntries(added.map((label) => [label, 'added' as const])),
    ...Object.fromEntries(removed.map((label) => [label, 'removed' as const])),
  };
}

/**
 * The duplicate candidate for one task: another open task whose normalized
 * title is identical, preferring the earliest created as canonical.
 */
export function findDuplicateOf(task: KanbanTask, all: readonly KanbanTask[]): { id: string; title: string } | undefined {
  // Never write to a running card, an ended card or a protected status (review, in-progress, custom keys).
  if (isEnded(task) || task.run?.status === 'running' || !isTriageable(task)) return undefined;
  const norm = normalizeTitle(task.title);
  if (!norm) return undefined;
  // A running earliest card may still be the canonical twin: naming it is
  // read-only and keeps the earliest-created canonical stable once it stops.
  const twins = all.filter((other) =>
    other.id !== task.id &&
    !isEnded(other) &&
    normalizeTitle(other.title) === norm,
  );
  if (twins.length === 0) return undefined;
  const canonical = [...twins, task].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
  if (canonical.id === task.id) return undefined;
  return { id: canonical.id, title: canonical.title };
}

/** One card's triage decision. Assignment only when the card has no assignee and the operator did not clear it. */
export function triageTask(task: KanbanTask, all: readonly KanbanTask[], config: KanbanTriageConfig): TriageDecision {
  const decision: TriageDecision = {};
  if (!task.assignee && !isAssignmentDismissed(task) && isTriageable(task) && task.run?.status !== 'running') {
    const rule = matchRule(rulesOf(config.rules), task.title);
    if (rule) {
      decision.assignee = rule.assignee;
      decision.rule = rule;
    }
  }
  if (config.duplicateLabels !== false) {
    const dup = findDuplicateOf(task, all);
    if (dup && !isDuplicateDismissed(task, dup.id)) {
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
  const plan: SweepPlan = { assignments: [], duplicates: [], cleanups: [], skippedRunning: 0 };
  const configuredMax = config.sweepMaxPerRun;
  const max = typeof configuredMax === 'number' && Number.isInteger(configuredMax) && configuredMax > 0
    ? configuredMax
    : 25;
  // Normalize each open title once and pick its canonical card up front so
  // planning stays linear in board size instead of rescanning every title per
  // card. Running cards remain canonical candidates (naming one is read-only).
  const normalized = new Map<string, string>();
  const canonicalByTitle = new Map<string, KanbanTask>();
  for (const task of open) {
    const norm = normalizeTitle(task.title);
    normalized.set(task.id, norm);
    if (!norm) continue;
    const current = canonicalByTitle.get(norm);
    if (!current || task.createdAt < current.createdAt ||
      (task.createdAt === current.createdAt && task.id.localeCompare(current.id) < 0)) {
      canonicalByTitle.set(norm, task);
    }
  }
  for (const task of open) {
    if (task.run?.status === 'running') {
      plan.skippedRunning++;
      continue;
    }
    let assignedThisSweep = false;
    if (!task.assignee && !isAssignmentDismissed(task) && isTriageable(task)) {
      const rule = matchRule(rulesOf(config.rules), task.title);
      // Never plan a write the 50-label schema cap will always reject: a full
      // card must not consume a sweep slot and starve the cards behind it.
      const hasRoom = task.labels.length < MAX_LABELS;
      if (rule && hasRoom && plan.assignments.length < max) {
        plan.assignments.push({ id: task.id, title: task.title, to: rule.assignee, rule: rule.why ?? rule.pattern });
        assignedThisSweep = true;
      }
    }
    if (config.duplicateLabels !== false && isTriageable(task)) {
      const norm = normalized.get(task.id) ?? '';
      const canonical = norm ? canonicalByTitle.get(norm) : undefined;
      const dup = canonical && canonical.id !== task.id ? canonical : undefined;
      // Duplicate labels naming any other card are stale after a canonical
      // changes or ends; cleanup keeps the card pointing at one canonical.
      const stale = staleDuplicateLabels(task, dup?.id);
      let duplicatePlanned = false;
      if (dup && !task.labels.includes(duplicateLabel(dup.id)) && !isDuplicateDismissed(task, dup.id)) {
        // Capacity after removing stale markers and adding the current one. A
        // planned assignment adds the triage label first, so count it too: a
        // duplicate write that would exceed the cap must not take a slot.
        const assignmentLabel = assignedThisSweep ? 1 : 0;
        const nextCount = task.labels.length + assignmentLabel - stale.length + 1;
        if (nextCount <= MAX_LABELS && plan.duplicates.length < max) {
          plan.duplicates.push({
            id: task.id,
            title: task.title,
            of: dup.id,
            ofTitle: dup.title,
            ...(stale.length > 0 ? { remove: stale } : {}),
          });
          duplicatePlanned = true;
        }
      }
      // Stale markers are cleaned independently of the duplicate budget: a
      // card whose duplicate write lost the sweep slot must not keep pointing
      // at an old canonical when the separate cleanup budget still has room.
      if (!duplicatePlanned && stale.length > 0 && plan.cleanups.length < max) {
        plan.cleanups.push({
          id: task.id,
          title: task.title,
          remove: stale,
          ...(dup ? { canonicalId: dup.id } : {}),
        });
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

/** Rules with canonical assignees; entries that fail canonicalization are dropped. */
export function loadTriageRules(config: unknown): TriageRule[] {
  const triage = triageConfigOf(config);
  const rules: TriageRule[] = [];
  for (const rule of rulesOf(triage?.rules)) {
    try {
      // Skip rules persisted before syntax/safety validation existed.
      if (!isValidTriagePatterns(rule.pattern, rule.not)) continue;
      const assignee = canonicalizeKanbanAssignee(rule.assignee);
      if (!assignee) continue;
      rules.push({ ...rule, assignee });
    } catch {
      // An invalid rule must not break the whole sweep.
    }
  }
  return rules;
}

export interface CreateTriage {
  assignee: TaskActor;
  labels: string[];
  note: string;
}

/**
 * Creation-time triage decision for a freshly created card: the assignee,
 * labels and feedback note to apply, or undefined when the board opts out or
 * the card does not qualify. Shared by direct creation and proposal-created
 * cards (approved and auto-policy), so every new card is routed alike.
 */
export function createTriageOf(task: KanbanTask, config: unknown): CreateTriage | undefined {
  const triage = triageConfigOf(config);
  if (!triage || triage.autoAssignOnCreate === false) return undefined;
  if (task.assignee || isAssignmentDismissed(task) || task.run?.status === 'running' || !isTriageable(task)) return undefined;
  const rule = matchRule(loadTriageRules(config), task.title);
  if (!rule) return undefined;
  // Keep the card editable: the update schema caps labels at 50, so never
  // append the marker past the limit (skip the change instead).
  if (task.labels.length >= MAX_LABELS) return undefined;
  const labels = [...task.labels, TRIAGE_LABEL];
  const note = rule.why
    ? `Nerve triage: auto-assigned via rule /${rule.pattern}/ — ${rule.why}. Clear the assignee to undo.`
    : `Nerve triage: auto-assigned via rule /${rule.pattern}/. Clear the assignee to undo.`;
  return { assignee: rule.assignee, labels, note };
}
