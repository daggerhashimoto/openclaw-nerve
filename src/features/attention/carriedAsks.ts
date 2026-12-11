/**
 * The chat questions the Desk last read, kept for the top bar's count while another view is open.
 *
 * Whether an agent's newest message asks the operator something is judged by a model run with
 * the chat's summary, and that run is only asked for while the Desk is on screen. Off screen the
 * board's count is read without it ({@link ./BoardFleetReader}), so the questions the Desk had
 * already read are carried over here: each with its chat's activity as it was when the judgment
 * landed. A carried question counts only while its chat has not moved since. Once the operator
 * answers, or the agent writes again, it drops out until the Desk reads that chat again: a count
 * that still said "waiting" after an answer would be worse than one that misses a new question.
 */

import { useSyncExternalStore } from 'react';
import { getSessionKey, type Session } from '@/types';
import { sessionActivity } from './today/buildDay';
import type { ThreadSummary } from './useAttentionSummaries';

export interface CarriedAsk {
  summary: ThreadSummary;
  /** The chat's newest activity when this judgment landed. */
  activity: number;
}

const NONE: ReadonlyMap<string, CarriedAsk> = new Map();
let carried: ReadonlyMap<string, CarriedAsk> = NONE;
const listeners = new Set<() => void>();

function asks(summary: ThreadSummary | undefined): summary is ThreadSummary {
  return Boolean(summary && summary.judged === true && summary.lastSpeaker === 'agent' && summary.ask);
}

/** `prev` with the questions these summaries hold; `prev` itself when nothing changed. Pure. */
export function carryAsks(
  prev: ReadonlyMap<string, CarriedAsk>,
  summaries: Record<string, ThreadSummary>,
  sessions: readonly Session[],
): ReadonlyMap<string, CarriedAsk> {
  const byKey = new Map<string, Session>();
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (key) byKey.set(key, session);
  }
  const next = new Map<string, CarriedAsk>();
  let changed = false;
  for (const [key, summary] of Object.entries(summaries)) {
    if (!asks(summary)) continue;
    const held = prev.get(key);
    // Only a finished judgment says the chat's newest message asks this. While a new one is being
    // written (or could not be), the Desk goes on showing the question it had, now beside the
    // chat's newer time: that is no reading of the newer message, so the question keeps the
    // activity it landed with, and one never read as finished is not carried at all.
    if (summary.status !== 'ready') {
      if (held) next.set(key, held);
      continue;
    }
    // The same judgment keeps the activity it landed with, so a chat that moved on stays dropped.
    if (held && held.summary.lastAt === summary.lastAt && held.summary.ask === summary.ask) {
      next.set(key, held);
      continue;
    }
    const session = byKey.get(key);
    next.set(key, { summary, activity: (session && sessionActivity(session)) ?? 0 });
    changed = true;
  }
  if (!changed && next.size === prev.size) return prev;
  return next;
}

/** The carried questions whose chat has not moved since they were read, as summaries by chat. Pure. */
export function standingAsks(
  held: ReadonlyMap<string, CarriedAsk>,
  sessions: readonly Session[],
): Record<string, ThreadSummary> {
  const standing: Record<string, ThreadSummary> = {};
  if (held.size === 0) return standing;
  for (const session of sessions) {
    const key = getSessionKey(session);
    const entry = key ? held.get(key) : undefined;
    if (entry && (sessionActivity(session) ?? 0) === entry.activity) standing[key] = entry.summary;
  }
  return standing;
}

/** The Desk, while it is on screen, notes the questions its summaries hold. */
export function noteJudgedAsks(summaries: Record<string, ThreadSummary>, sessions: readonly Session[]): void {
  const next = carryAsks(carried, summaries, sessions);
  if (next === carried) return;
  carried = next;
  for (const listener of listeners) listener();
}

/** Forget everything (tests). */
export function resetCarriedAsks(): void {
  if (carried === NONE) return;
  carried = NONE;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useCarriedAsks(): ReadonlyMap<string, CarriedAsk> {
  return useSyncExternalStore(subscribe, () => carried, () => NONE);
}
