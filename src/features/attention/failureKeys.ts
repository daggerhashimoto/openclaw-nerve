/**
 * The name of one failure: what the Desk, the chat and the agents list look up in the list of what was seen.
 * A new failure of the same chat or cron has another name, so one that was seen never hides the next.
 */
import { isSubagentSessionKey } from '@/features/sessions/sessionKeys';
import type { Session } from '@/types';

export function isoToMs(value?: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** When anything last happened in a chat. */
export function sessionActivity(session: Session | undefined): number | undefined {
  if (!session) return undefined;
  const { updatedAt, lastActivity, lastActivityAt } = session;
  const times = [
    typeof updatedAt === 'number' ? updatedAt : undefined,
    typeof lastActivityAt === 'number' ? lastActivityAt : undefined,
    typeof lastActivity === 'number' ? lastActivity : typeof lastActivity === 'string' ? isoToMs(lastActivity) : undefined,
  ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  return times.length ? Math.max(...times) : undefined;
}

/** A failed run of a chat. */
export function sessionFailureKey(sessionKey: string, { at, startedAt }: { at?: number; startedAt?: number }): string {
  // The run's start names it, so the live error and the listed end are one failure. The row of a
  // subagent keeps its first start when it is sent more work, so there the end names the run.
  return `sessions:${sessionKey}:session-failed:${(isSubagentSessionKey(sessionKey) ? undefined : startedAt) ?? at}`;
}

/** A failed run of a cron, by when it started. One without any run time keeps one name. */
export function cronFailureKey(jobId: string, startedAt: number | undefined, lastRun?: string): string {
  return `crons:${jobId}:cron-failed:${startedAt !== undefined ? new Date(startedAt).toISOString() : lastRun ?? 'unknown'}`;
}

/** Every name a thing on the Desk is marked seen by, so that its chat and the list of agents know it too. */
export function seenNames({ key, alsoSeenAs = [] }: { key: string; alsoSeenAs?: readonly string[] }): string[] {
  return [key, ...alsoSeenAs];
}

export function wasSeen(item: { key: string; alsoSeenAs?: readonly string[] }, seen: ReadonlySet<string>): boolean {
  return seenNames(item).some((name) => seen.has(name));
}
