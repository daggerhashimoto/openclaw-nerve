/** The measures of the chart of a cron's last runs, in design pixels. */

import type { CronReceipt } from '../cronReceipts';

/** The longest bar. */
const TALLEST = 44;
/** A run that took no time still shows. */
const LOWEST = 3;
/** The chart ends at the time limit once a run came this close to it. */
const NEAR_LIMIT = 1.4;

/** How many runs the chart holds, and from how many on it shows. */
export const CHART_RUNS = 32;
export const CHART_FROM = 5;

export function chartScale(runs: readonly CronReceipt[], timeoutSeconds?: number): { longest: number; limit: number | null; heights: number[] } {
  const longest = Math.max(1000, ...runs.map((run) => run.durationMs ?? 0));
  const allowed = timeoutSeconds ? timeoutSeconds * 1000 : 0;
  const limit = allowed > 0 && allowed <= longest * NEAR_LIMIT ? allowed : null;
  const scale = limit ?? longest;
  return { longest, limit, heights: runs.map((run) => Math.min(TALLEST, Math.max(LOWEST, Math.round(((run.durationMs ?? 0) / scale) * TALLEST)))) };
}
