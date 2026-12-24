/**
 * What the Desk says about each thing that waits or failed: the two lines of its row, its large form,
 * and the line it leaves behind when it was answered. Pure: every `now` is an argument. The words name
 * who did something only where the data does.
 */

import type { PaneState } from '@/lib/paneState';
import { daysFrom, formatClock, formatDayClock, timeInWords } from '@/lib/timeWords';
import { namesAndMore } from '@/lib/text/lists';
import { commandInSight } from '../approvalCommand';
import { reasonFor } from '../briefCopy';
import type { FailedAction, PendingAction } from '../deferredActions';
import { foldKindWords, type Fold } from '../folds';
import { decidingLine } from '../itemPresentation';
import { laterWords } from '../later';
import type { AttentionItem } from '../types';
import { ACTION_COPY } from '../useAttentionActions';

export interface RowWords {
  title: string;
  line?: string;
  /** The line is a command and stands in mono. */
  mono?: boolean;
  /** The gateway's warning about it, which has to be read before it is allowed. */
  warning?: string;
}

/** The color of an agent's key beside an item. */
export function keyStateOf(item: Pick<AttentionItem, 'kind'>): PaneState {
  switch (item.kind) {
    case 'approval':
    case 'ask':
    case 'review':
    case 'proposal':
      return 'operator';
    case 'task-failed':
    case 'cron-failed':
    case 'session-failed':
      return 'error';
    case 'task-running':
    case 'session-running':
      return 'live';
    default:
      return 'off';
  }
}

/** "at 10:15" today, "on Sat at 07:57" within the week. */
function atTime(ts: number, now: number): string {
  if (daysFrom(ts, now) === 0) return `at ${formatClock(ts)}`;
  const [day, ...time] = formatDayClock(ts, now).split(' ');
  return time.length > 0 ? `on ${day} at ${time.join(' ')}` : `at ${day}`;
}

/** "Next run at 10:45." for a job that fails, when it is known and still to come. */
export function nextRunWords(nextRun: number | undefined, now: number): string | undefined {
  if (nextRun === undefined || nextRun <= now) return undefined;
  return `Next run ${timeInWords(nextRun, now).split(',')[0]}.`;
}

function asSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return !flat || /[.!?…]["')\]]*$/.test(flat) ? flat : `${flat}.`;
}

/** Why it failed, on one line: the first line of the error, and when a job runs again. */
export function failureLine(item: AttentionItem, now: number): string | undefined {
  const reason = item.detail.error?.split('\n').find((line) => line.trim());
  return [reason && asSentence(reason), nextRunWords(item.detail.nextRun, now)].filter(Boolean).join(' ') || undefined;
}

/** "Inbox triage failed at 10:15". A run that was stopped without a word from the gateway may go on. */
export function failureTitle(item: AttentionItem, now: number): string {
  if (item.detail.runStatus === 'aborted') return `${item.title} may not have stopped`;
  return `${item.title} failed ${atTime(item.updatedAt, now)}`;
}

/** The two lines of a row. `who` is the agent's name, when one is known. */
export function rowWords(item: AttentionItem, who: string | undefined, now: number): RowWords {
  const agent = who ?? 'An agent';
  switch (item.kind) {
    case 'approval':
      return { title: `${agent} wants to run a command`, line: item.title, mono: true, warning: item.detail.warning?.trim() || undefined };
    case 'review':
      return { title: `${item.title} is ready to review`, line: decidingLine(item) };
    case 'proposal':
      return {
        title: item.detail.proposalChange ? `${agent} proposes a change to ${item.title}` : `${agent} proposes ${item.title}`,
        line: decidingLine(item) ?? (item.detail.proposalChange ? undefined : 'A new task'),
      };
    case 'ask':
      return {
        title: item.detail.chatName ? `${agent} has a question in ${item.detail.chatName}` : `${agent} has a question`,
        line: item.detail.ask,
      };
    case 'task-failed':
    case 'cron-failed':
    case 'session-failed':
      return { title: failureTitle(item, now), line: failureLine(item, now) };
    default:
      return { title: item.title, line: reasonFor(item, now) };
  }
}

/** Who and where, above the large line: "Forge asks" and "in Deploy to staging". */
export function leadHead(item: AttentionItem, who: string | undefined): { who: string; where?: string } {
  const agent = who ?? 'An agent';
  const chat = item.detail.chatName ?? item.detail.sessionName;
  const where = chat && chat !== who ? `in ${chat}` : undefined;
  switch (item.kind) {
    case 'approval':
      return { who: `${agent} asks`, where };
    case 'ask':
      return { who: `${agent} asks`, where };
    case 'review':
      return { who: who ?? 'Review' };
    case 'proposal':
      return { who: who ?? 'Proposal', where: who ? 'proposes' : undefined };
    case 'cron-failed':
      return { who: who ?? 'Cron', where: who ? 'cron' : undefined };
    case 'task-failed':
      return { who: who ?? 'Task', where: who ? 'task' : undefined };
    default:
      return { who: who ?? 'Chat' };
  }
}

/** The one large line. */
export function leadTitle(item: AttentionItem, who: string | undefined, now: number): string {
  if (item.kind === 'approval') return `${who ?? 'An agent'} wants to run a command`;
  if (item.kind === 'ask') return item.detail.ask ?? item.title;
  if (keyStateOf(item) === 'error') return failureTitle(item, now);
  return item.title;
}

/** The size of the large line: it steps down as the words grow into a paragraph. */
export function largeType(text: string): string {
  if (text.length <= 90) return 'type-display';
  return text.length <= 180 ? 'type-heading' : 'type-question';
}

/** Rows of three or more: "Forge has 6 tasks to review". */
export function foldTitle(fold: Pick<Fold, 'kind' | 'family'>, who: string, count: number): string {
  return `${who} has ${foldKindWords(fold, count)}`;
}

export interface Said {
  /** What was done, in heading color: "Allowed once." */
  strong: string;
  /** What that means. */
  rest?: string;
}

/** The line an answered row leaves behind. */
export function saidOf({ action, item, batch, later, receipt }: Pick<PendingAction, 'action' | 'item' | 'batch' | 'later' | 'receipt'>, who: string | undefined, now: number): Said {
  const agent = who ?? 'The agent';
  if (batch) return { strong: `${receipt ?? 'Done'}.` };
  switch (action) {
    case 'allow-once':
      return { strong: 'Allowed once.', rest: `${agent} can run ${item.kind === 'approval' && commandInSight(item) ? item.title : 'the command'}.` };
    case 'allow-always':
      return { strong: 'Always allowed.', rest: `${agent} need not ask for this command again.` };
    case 'deny':
      return { strong: 'Denied.', rest: `${agent} does not run the command.` };
    case 'approve':
      return { strong: 'Approved.', rest: `${item.title} is done.` };
    case 'request-changes':
      return { strong: 'Sent back.', rest: `${agent} gets your note and goes on with ${item.title}.` };
    case 'approve-proposal':
      return { strong: 'Approved.', rest: item.detail.proposalChange ? `${item.title} changes on the board.` : `${item.title} goes on the board.` };
    case 'reject-proposal':
      return { strong: 'Rejected.', rest: item.detail.proposalChange ? `${item.title} stays as it is.` : `${item.title} does not go on the board.` };
    case 'retry':
      return item.detail.resultRunKey
        ? { strong: 'Reading it again.', rest: `The result of ${item.title} is fetched once more.` }
        : { strong: 'Running again.', rest: `${item.title} starts once more.` };
    case 'run-cron':
      return { strong: 'Running again.', rest: `${item.title} starts once more.` };
    case 'pause-cron':
      return { strong: 'Paused.', rest: `${item.title} runs again when you turn it on.` };
    case 'stop':
      return { strong: 'Stopped.', rest: `${agent} ends its run of ${item.title}.` };
    case 'later':
      if (later && laterWords(later, now) === 'dismissed') return { strong: 'Dismissed.', rest: item.kind === 'ask' ? item.detail.ask : item.title };
      return { strong: `${receipt ?? 'Later'}.`, rest: item.kind === 'ask' ? item.detail.ask : item.title };
    case 'skip-question':
      return { strong: 'Skipped.', rest: `${agent} goes on without an answer.` };
    case 'answer-question':
      return { strong: 'Answer sent.', rest: `${agent} can go on.` };
    case 'mark-seen':
      return { strong: 'Marked as seen.', rest: `${item.title} comes back when it fails again.` };
  }
}

/** A decision that has not gone out because the line is down. It claims nothing, and says what is kept. */
export function unsentOf({ action, item, batch, status }: Pick<PendingAction, 'action' | 'item' | 'batch' | 'status'>, cut: boolean): Said {
  const { label } = ACTION_COPY[action];
  const what = batch ? `“${label}” for these ${batch.members.length}`
    : action === 'answer-question' ? `Your answer to “${item.title}”`
    : `“${label}” for ${action === 'skip-question' ? `“${item.title}”` : item.title}`;
  return { strong: `Not sent${status === 'unsent' ? '' : ' yet'}, because the line ${cut ? 'is' : 'was'} down.`, rest: `${what} is kept here.` };
}

/** An action that did not go through: "Could not allow “npm run deploy”. The command was denied elsewhere." */
export function failedOf({ action, item, error }: Pick<FailedAction, 'action' | 'item' | 'error'>): Said {
  const reason = asSentence(error.replace(/^Could not [^:]+: /, ''));
  return { strong: `Could not ${ACTION_COPY[action].verb} “${item.title}”.`, rest: reason.charAt(0).toUpperCase() + reason.slice(1) };
}

/** What stands in the place of a row that went without a press here. */
export function goneWords(title: string): Said {
  return { strong: 'Settled elsewhere.', rest: title };
}

/** "Forge, Atlas and Scout all have work." */
export function whoWorks(names: readonly string[]): string {
  const unique = [...new Set(names)];
  if (unique.length === 0) return 'Nobody is at work.';
  if (unique.length === 1) return `${unique[0]} has work.`;
  return `${namesAndMore(unique, 3)} ${unique.length === 2 ? 'both' : 'all'} have work.`;
}
