import type { ReactNode } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { formatDayClock } from '@/lib/timeWords';
import { joinWords } from '@/lib/text/lists';
import { NOT_CONNECTED } from '../briefCopy';
import type { AttentionSources, SourceStatus } from '../types';
import { useDeskEnv } from './deskEnv';
import { SOURCE_NAMES, statusOf } from './sourceWords';

interface SourceNotesProps {
  sources: AttentionSources;
  cronRuns: SourceStatus;
  later: SourceStatus;
  seen: SourceStatus;
  /** The questions in the chats could not be judged. */
  summariesFailed: boolean;
  /** Approvals of plugins could not be read. */
  pluginsFailed: boolean;
  /** Why the day's sentence could not be written. */
  sentenceError?: string;
  /** Why the agents could not be read, and how old the list on screen is. */
  agentsError?: string | null;
  agentsReadAt?: number | null;
  offline: boolean;
  /** The line to the gateway is down since then. */
  lostSince: number | null;
  now: number;
  onRetry: () => void;
}

/**
 * What could not be read, in one line under the day's sentence: each source fails alone and is named,
 * with its reason. Without a connection one line stands for all of them.
 */
export function SourceNotes({
  sources, cronRuns, later, seen, summariesFailed, pluginsFailed, sentenceError, agentsError, agentsReadAt, offline, lostSince, now, onRetry,
}: SourceNotesProps) {
  const { onOpen } = useDeskEnv();
  if (offline) return <p className="desk-note type-small" role="status">You are offline. This is what was last known.</p>;
  if (lostSince !== null) return <p className="desk-note type-small" role="status">Not connected since {formatDayClock(lostSince, now)}. This is what was last known.</p>;

  const failed = (status: SourceStatus) => status.state === 'error' && status.error !== NOT_CONNECTED;
  const named: { name: string; error?: string }[] = (['tasks', 'proposals', 'crons', 'approvals', 'asks'] as const)
    .filter((source) => failed(statusOf(sources, source)))
    .map((source) => ({ name: SOURCE_NAMES[source], error: statusOf(sources, source).error }));
  if (summariesFailed && !failed(statusOf(sources, 'asks'))) named.push({ name: SOURCE_NAMES.asks });
  if (failed(cronRuns) && sources.crons.state === 'live') named.push({ name: 'cron runs', error: cronRuns.error });
  if (pluginsFailed) named.push({ name: 'requests of plugins' });
  if (failed(later)) named.push({ name: 'what is set aside', error: later.error });
  if (failed(seen)) named.push({ name: 'what was marked as seen', error: seen.error });
  if (sentenceError !== undefined) named.push({ name: 'the day’s sentence', error: sentenceError });
  const cronsFailed = failed(sources.crons) || named.some(({ name }) => name === 'cron runs');
  const tasksFailed = failed(sources.tasks) || failed(sources.proposals);
  const words = joinWords(named.map(({ name, error }) => (error?.trim() ? `${name} (${error.trim()})` : name)));

  const notes: ReactNode[] = [];
  if (agentsError) {
    notes.push(
      <span key="agents">
        {agentsError}.{agentsReadAt != null && ` This is the list from ${formatDayClock(agentsReadAt, now)}.`} <WordButton onClick={onRetry}>Try again</WordButton>
      </span>,
    );
  }
  if (named.length > 0) notes.push(<span key="failed">{words[0].toUpperCase() + words.slice(1)} could not be read, so something may be missing here.</span>);
  if (sentenceError !== undefined && !agentsError) notes.push(<WordButton key="retry" onClick={onRetry}>Try again</WordButton>);
  if (sources.tasks.state === 'off') notes.push(<span key="off">Tasks are turned off.</span>);
  if (cronsFailed) notes.push(<WordButton key="crons" onClick={() => onOpen({ type: 'source', source: 'crons' })}>Open Crons</WordButton>);
  if (tasksFailed) notes.push(<WordButton key="tasks" onClick={() => onOpen({ type: 'source', source: 'tasks' })}>Open Tasks</WordButton>);
  if (notes.length === 0) return null;
  return <p data-testid="attention-source-line" role={agentsError || sentenceError !== undefined ? 'status' : undefined} className="desk-note type-small">{notes}</p>;
}
