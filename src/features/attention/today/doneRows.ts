/**
 * What the Desk lists under Done today: the tasks that were finished and the crons that ran, newest first.
 * A cron stands there once, with its latest run; every run is behind the line under the list. Pure.
 */

import { agentOfJob } from '@/features/workspace/cronForm';
import { isFailedCronStatus } from '@/features/workspace/cronStatus';
import { formatClock } from '@/lib/timeWords';
import type { Day, DayRow, ReceiptCounts } from './buildDay';

/** The agent of a row: the one its data names, or the one its job runs as. */
export function agentOfRow(row: DayRow): string | undefined {
  return row.agentId ?? (row.cron ? agentOfJob(row.cron.job) || undefined : undefined);
}

/** A job that fails now stands above, among what needs a look. One whose latest run was skipped did nothing. */
function ranWell({ cron }: DayRow): boolean {
  if (!cron || cron.failing || !cron.latest) return false;
  const status = cron.latest.status.toLowerCase();
  return status !== 'skipped' && !isFailedCronStatus(status);
}

export function doneRows({ done, cronsOk }: Pick<Day, 'done' | 'cronsOk'>): DayRow[] {
  const listed = new Set(done.flatMap(({ cronId }) => (cronId ? [cronId] : [])));
  return [...done, ...cronsOk.filter((row) => row.cronId && !listed.has(row.cronId) && ranWell(row))]
    .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
}

/** When it was done: for a cron the start of its run, as in the list of crons. */
export function timeOfRow({ cron, key, at }: DayRow): number {
  return (!key.endsWith(':failed') && cron?.latest?.runAt) || at;
}

/** What stands beside a cron that failed earlier today and does not any more. */
export function afterFailure({ cron, key }: DayRow): string | undefined {
  if (!cron || !key.endsWith(':failed')) return undefined;
  if (!cron.enabled) return 'failed, now paused';
  if (cron.recoveredAt !== undefined) return 'recovered';
  return cron.checkedAt === undefined ? 'failed' : 'fine again';
}

/** "Failed 09:00 and 09:30, recovered 10:00." for the open row of such a cron. */
export function failureStory({ cron }: DayRow): string | undefined {
  if (!cron || cron.failedAt.length === 0) return undefined;
  const times = cron.failedAt.map(formatClock);
  const failed = times.length > 3 ? `${times.length} times, last at ${times.at(-1)}` : `at ${times.join(times.length === 2 ? ' and ' : ', ')}`;
  if (!cron.enabled) return `Failed ${failed}, and is paused now.`;
  if (cron.recoveredAt !== undefined) return `Failed ${failed}, and ran well again at ${formatClock(cron.recoveredAt)}.`;
  if (cron.checkedAt !== undefined) return `Failed ${failed}. A check at ${formatClock(cron.checkedAt)} was fine.`;
  return `Failed ${failed}.`;
}

/** "12 cron runs, all fine", "12 cron runs, 1 failed, 2 skipped". `partial`: some of the history is missing. */
export function runsLine(counts: ReceiptCounts, partial: boolean): string {
  const { okRuns, failedRuns, skippedRuns, unknownRuns, manualRuns } = counts;
  const total = okRuns + failedRuns + skippedRuns + unknownRuns + manualRuns;
  const others = [
    failedRuns > 0 && `${failedRuns} failed`,
    skippedRuns > 0 && `${skippedRuns} skipped`,
    unknownRuns > 0 && `${unknownRuns} without a result`,
    manualRuns > 0 && `${manualRuns} started by hand`,
  ].filter(Boolean);
  const words = others.length > 0 ? others.join(', ') : 'all fine';
  return `${total} cron ${total === 1 ? 'run' : 'runs'}, ${total === 1 && others.length === 0 ? 'fine' : words}${partial ? '. Not every run could be read' : ''}`;
}
