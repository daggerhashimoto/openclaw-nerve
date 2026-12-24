import { joinWords } from '@/lib/text/lists';
import type { AttentionSource, AttentionSources, SourceStatus } from '../types';

/** What each source is called in a sentence. */
export const SOURCE_NAMES: Record<AttentionSource, string> = {
  tasks: 'tasks', proposals: 'proposals', crons: 'crons', sessions: 'agents', approvals: 'commands to allow', asks: 'chats',
};

export const statusOf = (sources: AttentionSources, source: AttentionSource): SourceStatus => sources[source] ?? { state: 'off' };

/** The sources that are still being read for the first time, in words. */
export function loadingWords(sources: AttentionSources): string | undefined {
  const tasksOff = sources.tasks.state === 'off';
  const loading = (Object.keys(SOURCE_NAMES) as AttentionSource[])
    .filter((source) => statusOf(sources, source).state === 'loading' && !(source === 'proposals' && tasksOff));
  return loading.length > 0 ? `Loading ${joinWords(loading.map((source) => SOURCE_NAMES[source]))}.` : undefined;
}
