/** When a summary's placeholder shows, and how wide a chat's is. Pure, apart from the hook that fetches summaries. */

import type { ThreadSummary } from './useAttentionSummaries';

/**
 * A summary that was asked for and has no text yet: the server has not answered, or is writing
 * the first one. A summary being refreshed keeps its old text, so it is not awaited; nor is one
 * that failed, came back empty, or was never asked for (no shimmer may wait on nothing).
 */
export function summaryAwaited(summary: ThreadSummary | undefined, asked: boolean): boolean {
  return asked && (!summary || (summary.status === 'pending' && !summary.text));
}

const GIST_WIDTHS = ['72%', '58%', '66%', '80%', '52%', '62%'];

/** A chat's one-line placeholder width, steady for its key, so a list of them reads like text. */
export function gistShimmerWidth(key: string): string {
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) | 0;
  return GIST_WIDTHS[Math.abs(hash) % GIST_WIDTHS.length];
}
