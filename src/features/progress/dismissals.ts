import type { PlanStep } from './plan';

/**
 * Cards the operator closed with X, kept in this browser so a reload does not bring them back.
 * One entry per gateway card, not per session id: OpenClaw can give a session a new id and keep its card.
 * Blocked, full or damaged storage behaves as empty and never throws.
 */

export const DISMISSALS_KEY = 'nerve:progress:dismissed';

/** Most cards remembered; the latest dismissals win. */
export const DISMISSAL_CAP = 100;

export interface Dismissal {
  revision: number;
  /** When the dismissed revision was saved. Tells it from a new card that reached the same revision. */
  updatedAt?: number;
  observedThrough: number;
  /** Start of the run that was active, or the last one, when the card was closed. */
  startedAt?: number;
  idleRevision?: number;
  /** The dismissed plan. A note-only card has none. */
  plan?: PlanStep[];
  /** X also cleared the card on the gateway, so an empty gateway does not end this dismissal. */
  cleared?: boolean;
}

export type Dismissals = Readonly<Record<string, Dismissal>>;

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isPlan = (value: unknown): value is PlanStep[] => Array.isArray(value) && value.length > 0
  && value.every(step => typeof step?.text === 'string' && typeof step.done === 'boolean');

function parseDismissal(value: unknown): Dismissal | null {
  if (!value || typeof value !== 'object') return null;
  const { revision, updatedAt, observedThrough, startedAt, idleRevision, plan, cleared } = value as Record<string, unknown>;
  if (!isRevision(revision) || !isTime(observedThrough)) return null;
  return {
    revision, observedThrough,
    ...(isTime(updatedAt) && { updatedAt }),
    ...(isTime(startedAt) && { startedAt }),
    ...(isRevision(idleRevision) && { idleRevision }),
    ...(isPlan(plan) && { plan: plan.map(({ text, done }) => ({ text, done })) }),
    ...(cleared === true && { cleared }),
  };
}

export function readDismissals(): Dismissals {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(DISMISSALS_KEY) ?? '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).flatMap(([card, value]) => {
      const dismissal = parseDismissal(value);
      return dismissal ? [[card, dismissal]] : [];
    }));
  } catch {
    return {};
  }
}

export function withDismissal(dismissals: Dismissals, card: string, dismissal: Dismissal): Dismissals {
  const others = Object.entries(dismissals).filter(([key]) => key !== card);
  return Object.fromEntries([...others, [card, dismissal]].slice(-DISMISSAL_CAP));
}

/** The same map comes back when the card has no dismissal that matches. */
export function withoutDismissal(dismissals: Dismissals, card: string, matches: (dismissal: Dismissal) => boolean): Dismissals {
  if (!Object.hasOwn(dismissals, card) || !matches(dismissals[card])) return dismissals;
  return Object.fromEntries(Object.entries(dismissals).filter(([key]) => key !== card));
}

/** Changes what is stored now, so another tab's dismissals survive. */
export function updateStoredDismissals(change: (stored: Dismissals) => Dismissals): void {
  const stored = readDismissals();
  const next = change(stored);
  if (next === stored) return;
  try {
    localStorage.setItem(DISMISSALS_KEY, JSON.stringify(next));
  } catch {
    // The dismissal still holds until the page is reloaded.
  }
}
