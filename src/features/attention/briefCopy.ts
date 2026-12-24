/**
 * Words for the board: what kind an item is and why it is here. Pure: every time comes from the arguments.
 * Nothing here calls agent-reported work verified or approved.
 */

import { timeAgo } from '@/lib/formatting';
import { formatClock, formatDayClock } from '@/lib/timeWords';
import type { AttentionBrief, AttentionItem } from './types';

export { formatClock, formatDayClock };

type SourceState = 'loading' | 'live' | 'error' | 'off';

/** The error a socket-fed source carries while the gateway is lost. */
export const NOT_CONNECTED = 'not connected';

function sameLocalDay(a: number, b: number): boolean {
  const first = new Date(a);
  const second = new Date(b);
  return first.getFullYear() === second.getFullYear()
    && first.getMonth() === second.getMonth()
    && first.getDate() === second.getDate();
}

/** `at HH:MM` when `ts` is today, otherwise `Sat 07:57`. */
function atDayClock(ts: number, now: number): string {
  return sameLocalDay(ts, now) ? `at ${formatClock(ts)}` : formatDayClock(ts, now);
}

/** Proposals live on the task board, so they are off whenever tasks are. */
function stateOf(brief: AttentionBrief, source: 'tasks' | 'proposals' | 'crons'): SourceState {
  return source === 'proposals' && brief.sources.tasks.state === 'off' ? 'off' : brief.sources[source].state;
}

/** "5m ago", or "just now" inside the first minute. */
function ago(ts: number, now: number): string {
  const age = timeAgo(ts, now);
  return age === 'now' ? 'just now' : `${age} ago`;
}

/** The line over a note shown as evidence: "Note from Forge · 5h ago". */
export function noteLine(author: string, at: number, now: number): string {
  return `Note from ${author} · ${ago(at, now)}`;
}

/** The time the board is as fresh as: the stalest live polled source, else now. */
export function checkedAt(brief: AttentionBrief, now: number): number {
  const times = (['tasks', 'proposals', 'crons'] as const)
    .filter((source) => stateOf(brief, source) === 'live')
    .map((source) => brief.sources[source].checkedAt)
    .filter((at): at is number => typeof at === 'number');
  return times.length > 0 ? Math.min(...times) : now;
}

/** Failures that need the operator: everything blocked except runs that only went quiet. */
export function failingItems(items: AttentionItem[]): AttentionItem[] {
  return items.filter((item) => item.kind !== 'gone-quiet');
}

/** The kind of an item in a word. */
export function kindWord(item: AttentionItem): string {
  switch (item.kind) {
    case 'approval':
      return 'Approval';
    case 'ask':
      return 'Question';
    case 'review':
      return 'Review';
    case 'proposal':
      return item.detail.proposalChange ? 'Change proposal' : 'Proposal';
    case 'task-failed':
      return item.detail.runStatus === 'aborted' ? 'Stop not confirmed' : 'Run failed';
    case 'cron-failed':
      return 'Cron failed';
    case 'session-failed':
      return 'Run failed';
    case 'gone-quiet':
      return 'Gone quiet';
    case 'task-running':
    case 'session-running':
      return 'Running';
    case 'task-finished':
      return 'Run finished';
    case 'cron-recovered':
      return 'Cron recovered';
  }
}

/** When and why an item is here, in words. */
export function reasonFor(item: AttentionItem, now: number): string {
  switch (item.kind) {
    case 'approval': {
      const expires = item.detail.expiresAt;
      const asked = `Asked ${ago(item.updatedAt, now)}`;
      return expires !== undefined && expires > now ? `${asked} · expires ${atDayClock(expires, now)}` : asked;
    }
    case 'ask':
      return ago(item.updatedAt, now);
    case 'review':
      return `Ready ${ago(item.updatedAt, now)}`;
    case 'proposal':
      return ago(item.updatedAt, now);
    case 'task-failed':
    case 'session-failed':
      return `${kindWord(item)} ${ago(item.updatedAt, now)}`;
    case 'gone-quiet':
      return `Quiet for ${timeAgo(item.detail.quietSince ?? item.updatedAt, now)}`;
    case 'cron-failed': {
      const nextRun = item.detail.nextRun;
      const failed = `Cron failed ${ago(item.updatedAt, now)}`;
      return nextRun !== undefined && nextRun > now
        ? `${failed} · next run ${formatDayClock(nextRun, now)}`
        : failed;
    }
    case 'task-running':
    case 'session-running': {
      if (item.detail.startUnknown) return 'Running';
      const age = timeAgo(item.updatedAt, now);
      return age === 'now' ? 'Just started' : `Running for ${age}`;
    }
    case 'task-finished':
      return `Run finished ${ago(item.updatedAt, now)}`;
    case 'cron-recovered': {
      const failedAt = item.detail.failedAt;
      const failed = failedAt !== undefined ? `Failed ${formatDayClock(failedAt, now)}, ` : 'Failed, ';
      return `${failed}recovered ${formatDayClock(item.updatedAt, now)}`;
    }
  }
}
