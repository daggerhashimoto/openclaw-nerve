import { formatDayClock } from '@/lib/timeWords';
import type { PaneState } from '@/lib/paneState';

/** What a row of the agents list knows about its chat. */
export interface RowSignals {
  /** The last run failed, with the time it did when that is recorded. */
  failed?: { at?: number } | null;
  /** A question of the agent is open. */
  asks?: boolean;
  /** A command waits for an OK. */
  approves?: boolean;
  /** It works, since when if that is recorded. */
  works?: { since?: number } | null;
  /** Its task is in Review. */
  reviews?: boolean;
  /** A reply nobody has read. */
  replied?: boolean;
}

export type RowNoteKind = 'failed' | 'asks' | 'approve' | 'works' | 'review' | 'reply';

export interface RowNote {
  kind: RowNoteKind;
  lamp: Exclude<PaneState, 'off'>;
  /** The words at the right end. Work under way with a known start shows a clock in their place. */
  words: string;
  /** When the run under way began. */
  since?: number;
}

/**
 * The one thing a row says: the first that applies of failed, asks you, to approve, working, to
 * review, new reply. A chat at rest says nothing.
 */
export function rowNote({ failed, asks, approves, works, reviews, replied }: RowSignals, now: number): RowNote | null {
  if (failed) return { kind: 'failed', lamp: 'error', words: failed.at === undefined ? 'failed' : `failed ${formatDayClock(failed.at, now)}` };
  if (asks) return { kind: 'asks', lamp: 'operator', words: 'asks you' };
  if (approves) return { kind: 'approve', lamp: 'operator', words: 'to approve' };
  if (works) return { kind: 'works', lamp: 'live', words: 'working', since: works.since };
  if (reviews) return { kind: 'review', lamp: 'operator', words: 'to review' };
  if (replied) return { kind: 'reply', lamp: 'operator', words: 'new reply' };
  return null;
}

const FOLDED: Record<RowNoteKind, (count: number) => string> = {
  failed: (count) => `${count} failed`,
  asks: (count) => (count === 1 ? '1 asks you' : `${count} ask you`),
  approve: (count) => `${count} to approve`,
  works: (count) => `${count} working`,
  review: (count) => `${count} to review`,
  reply: (count) => `${count} new`,
};

const ORDER: RowNoteKind[] = ['failed', 'asks', 'approve', 'works', 'review', 'reply'];

/** What a folded row says for the chats inside it: the most urgent thing, and how often. */
export function foldedNote(inside: readonly (RowNote | null)[]): RowNote | null {
  for (const kind of ORDER) {
    const found = inside.filter((note) => note?.kind === kind);
    if (found.length > 0) return { kind, lamp: found[0]!.lamp, words: FOLDED[kind](found.length) };
  }
  return null;
}
