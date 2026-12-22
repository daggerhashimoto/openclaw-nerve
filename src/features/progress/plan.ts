import type { ProgressStep } from './cardModel';

/** What a dismissal remembers of a plan, to tell the same task going on from a new one. */
export interface PlanStep {
  text: string;
  done: boolean;
}

const TEXT_MAX = 80;

export function toPlan(steps: readonly ProgressStep[]): PlanStep[] {
  return steps.map(({ step, status }) => ({
    text: step.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, TEXT_MAX),
    done: status === 'completed',
  }));
}

function byText(plan: readonly PlanStep[]): Map<string, boolean> {
  const steps = new Map<string, boolean>();
  for (const { text, done } of plan) steps.set(text, done && steps.get(text) !== false);
  return steps;
}

/** One agent edits its plan as it works, so half of the shorter plan is enough. */
export function sharesMostSteps(before: readonly PlanStep[], after: readonly PlanStep[]): boolean {
  const old = byText(before);
  const next = byText(after);
  const shared = [...next.keys()].filter(text => old.has(text)).length;
  return shared * 2 >= Math.min(old.size, next.size);
}

/**
 * Different tasks often share steps such as "Run the tests", so a later run only continues a plan
 * it extends or shortens. One that reopens a finished step is starting over.
 */
export function continuesPlan(before: readonly PlanStep[], after: readonly PlanStep[]): boolean {
  const old = byText(before);
  const next = byText(after);
  const [shorter, longer] = old.size <= next.size ? [old, next] : [next, old];
  return [...shorter.keys()].every(text => longer.has(text))
    && [...next].every(([text, done]) => done || !old.get(text));
}
