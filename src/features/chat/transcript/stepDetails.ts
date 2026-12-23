import { useMemo } from 'react';
import { formatDuration } from '@/lib/timeWords';
import { extractEditBlocks, extractWriteBlocks } from '../edit-blocks';
import { timeOfCall } from './callTimes';
import type { WorkStep } from './steps';

/** How long a call took, when it was watched while it ran. */
export function timeTaken(step: WorkStep): string | undefined {
  const time = timeOfCall(step.callId, step.at);
  return time?.endedAt !== undefined ? formatDuration(time.endedAt - time.startedAt) || undefined : undefined;
}

/** The diffs and files a call wrote. */
export function useChanges(step: WorkStep) {
  return useMemo(() => ({ edits: extractEditBlocks(step.rawText), files: extractWriteBlocks(step.rawText) }), [step.rawText]);
}
