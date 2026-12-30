/**
 * An agent's plan with the work it did under each step, and how long each step took.
 *
 * The plan itself says only what is done, under way and to come. When a step began and ended, and which
 * calls belong to it, is told by the agent's own updates of the plan, which stand among its calls, and by
 * the versions of the plan this page saw arrive. What neither says stays unsaid: no time, and the call
 * stands before the plan instead of under a step it may not belong to.
 */

import type { ProgressStep, StepState } from '@/features/progress/cardModel';
import { isPlanUpdate, type WorkStep } from './steps';

/** The plan as it was at one moment. */
export interface PlanVersion {
  at: number;
  steps: readonly ProgressStep[];
  /** It is not known when its current step began, only that it was under way by then. */
  underWay?: boolean;
}

export interface PlannedStep {
  key: string;
  text: string;
  status: StepState;
  startedAt?: number;
  endedAt?: number;
  work: WorkStep[];
  /** What the operator put into the reply while this step was under way. */
  added: WorkStep[];
}

const nameOf = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

const STATES = new Set<unknown>(['pending', 'in_progress', 'completed']);

/** The plan a call wrote; null when the call wrote none, or one this page cannot read. */
export function planOfCall(step: WorkStep): ProgressStep[] | null {
  if (!isPlanUpdate(step)) return null;
  const { plan, steps, todos } = step.call?.input ?? {};
  const list = [plan, steps, todos].find(Array.isArray) as unknown[] | undefined;
  const read = list?.flatMap((item) => {
    const entry = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const text = [entry.step, entry.content].find((value) => typeof value === 'string' && value.trim());
    return typeof text === 'string' && STATES.has(entry.status) ? [{ step: text.trim(), status: entry.status as StepState }] : [];
  });
  return read && read.length > 0 && read.length === list?.length ? read : null;
}

interface Span { startedAt?: number; endedAt?: number }

/** When each step began and ended, from the versions in order. */
function spansOf(versions: readonly PlanVersion[]): Map<string, Span> {
  const spans = new Map<string, Span>();
  for (const { at, steps, underWay } of versions) {
    for (const { step, status } of steps) {
      const name = nameOf(step);
      const span = spans.get(name);
      if (status === 'pending') {
        // Taken back: it begins anew.
        if (span) spans.delete(name);
      } else if (status === 'in_progress') {
        if (!span || span.endedAt !== undefined) spans.set(name, underWay ? {} : { startedAt: at });
      } else if (!span) spans.set(name, { endedAt: at });
      else if (span.endedAt === undefined) spans.set(name, { ...span, endedAt: at });
    }
  }
  return spans;
}

/**
 * Puts the work of a run on its plan. `versions` are those this page saw arrive; the updates among the
 * calls count for more, because they also say between which calls the plan changed.
 */
export function placeOnPlan(plan: readonly ProgressStep[], work: readonly WorkStep[], versions: readonly PlanVersion[]): {
  steps: PlannedStep[];
  /** Work from before the plan, or that no step can be named for. */
  before: WorkStep[];
  /** The same for what the operator put into the reply. */
  added: WorkStep[];
} {
  const placed = new Map<string, WorkStep[]>();
  const before: WorkStep[] = [];
  const written: PlanVersion[] = [];
  const known = new Set(plan.map(({ step }) => nameOf(step)));
  const seen = [...versions].sort((a, b) => a.at - b.at);
  const underWayAt = (step: WorkStep): string | undefined => {
    const last = written.length > 0 ? written[written.length - 1] : seen.filter(({ at }) => at <= step.at).at(-1);
    return last?.steps.find(({ status }) => status === 'in_progress')?.step;
  };

  for (const step of work) {
    const update = planOfCall(step);
    if (update) {
      written.push({ at: step.at, steps: update });
      continue;
    }
    if (isPlanUpdate(step)) continue;
    const name = nameOf((step.live?.phase === 'running' ? plan.find(({ status }) => status === 'in_progress')?.step : undefined) ?? underWayAt(step) ?? '');
    if (known.has(name)) placed.set(name, [...(placed.get(name) ?? []), step]);
    else before.push(step);
  }

  const spans = spansOf(written.length > 0 ? written : seen);
  const steps = plan.map(({ step, status }, i) => {
    const name = nameOf(step);
    // By its words, so that a step stays itself when the agent puts another one before it
    const time = plan.slice(0, i).filter((before) => nameOf(before.step) === name).length;
    const { startedAt, endedAt } = spans.get(name) ?? {};
    return {
      key: `plan-${name}${time > 0 ? `#${time}` : ''}`,
      text: step,
      status,
      ...(status !== 'pending' && startedAt !== undefined ? { startedAt } : {}),
      ...(status === 'completed' && startedAt !== undefined && endedAt !== undefined ? { endedAt } : {}),
      work: (placed.get(name) ?? []).filter((one) => one.kind !== 'added'),
      added: (placed.get(name) ?? []).filter((one) => one.kind === 'added'),
    };
  });
  return { steps, before: before.filter((step) => step.kind !== 'added'), added: before.filter((step) => step.kind === 'added') };
}

/** "340 of 1,200 files", or "PRs reviewed: 12 of 30" when the agent named what it counts in a phrase. */
export function measureInWords({ label, value, max }: { label: string; value: number; max: number }): string {
  const count = `${value.toLocaleString('en-US')} of ${max.toLocaleString('en-US')}`;
  const what = label.replace(new RegExp(`[\\s·:,(-]*${value}\\s*/\\s*${max}\\)?`), '').trim();
  if (!what || what === 'Progress') return count;
  return /^[a-z]/.test(what) && !/\s/.test(what) ? `${count} ${what}` : `${what}: ${count}`;
}
