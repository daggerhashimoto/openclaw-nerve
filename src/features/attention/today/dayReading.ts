import { countOf } from '@/lib/text/lists';
import type { DaySummaryState } from './useDaySummary';

type DayCounts = { sessions: number; done: number; merged: number; cronFailed: number };

/** A slow writer does not mean Desk lost its sources. Keep polling independently of this reading. */
export function dayReading(summary: DaySummaryState | undefined, facts: { counts: DayCounts; missing: string[] } | null): DaySummaryState | undefined {
  if (!facts || summary?.status !== 'error' || summary.error !== 'Timed out' || summary.text?.trim()) return summary;
  const { sessions, done, merged, cronFailed } = facts.counts;
  const progress = [countOf(sessions, 'session'), countOf(done, 'task') + ' completed', countOf(merged, 'PR') + ' merged'];
  if (cronFailed) progress.unshift(countOf(cronFailed, 'scheduled job') + ' failed');
  const prefix = facts.missing.length ? 'Partial count today' : 'Today';
  return { status: 'ready', text: `${prefix}: ${progress.join(', ')}.` };
}
