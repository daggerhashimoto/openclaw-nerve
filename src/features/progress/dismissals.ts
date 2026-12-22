/**
 * Cards the operator closed with X, kept in this browser so a reload does not bring them back.
 * One entry per gateway card, not per session id: OpenClaw can give a session a new id and keep its card.
 * Blocked, full or damaged storage behaves as empty and never throws.
 */

const KEY = 'nerve:progress:dismissed';

/** Most cards remembered; the latest dismissals win. */
export const DISMISSAL_CAP = 100;

export interface Dismissal {
  revision: number;
  /** When the dismissed revision was saved. Tells it from a new card that reached the same revision. */
  updatedAt?: number;
  observedThrough: number;
  idleRevision?: number;
}

export type Dismissals = Readonly<Record<string, Dismissal>>;

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function parseDismissal(value: unknown): Dismissal | null {
  if (!value || typeof value !== 'object') return null;
  const { revision, updatedAt, observedThrough, idleRevision } = value as Record<string, unknown>;
  if (!isRevision(revision) || !isTime(observedThrough)) return null;
  return {
    revision, observedThrough,
    ...(isTime(updatedAt) && { updatedAt }),
    ...(isRevision(idleRevision) && { idleRevision }),
  };
}

export function readDismissals(): Dismissals {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).flatMap(([card, value]) => {
      const dismissal = parseDismissal(value);
      return dismissal ? [[card, dismissal]] : [];
    }));
  } catch {
    return {};
  }
}

/** The same map comes back when there is nothing to change. */
export function withDismissal(dismissals: Dismissals, card: string, dismissal?: Dismissal): Dismissals {
  if (!dismissal && !Object.hasOwn(dismissals, card)) return dismissals;
  const others = Object.entries(dismissals).filter(([key]) => key !== card);
  return Object.fromEntries(dismissal ? [...others, [card, dismissal]].slice(-DISMISSAL_CAP) : others);
}

/** Changes one card on top of what is stored now, so another tab's dismissals survive. */
export function saveDismissal(card: string, dismissal?: Dismissal): void {
  const stored = readDismissals();
  const next = withDismissal(stored, card, dismissal);
  if (next === stored) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // The dismissal still holds until the page is reloaded.
  }
}
