import { CommandText } from '@/features/approvals/CommandText';
import { placeOf } from '@/features/approvals/chatApprovals';
import { WordButton } from '@/components/ui/WordButton';
import { formatClock } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import type { ItemView } from '../itemPresentation';
import { SummaryShimmer } from '../textBits';
import type { AttentionItem } from '../types';
import type { ThreadSummary } from '../useAttentionSummaries';
import { ClampedText } from './ClampedText';
import { keyStateOf, nextRunWords } from './deskWords';

/** "The run finished at 06:52", in words that never claim that the work was checked. */
function runLine({ kind, detail: { runStatus, runEndedAt } }: AttentionItem): string | null {
  if (!runStatus || kind === 'task-failed') return null;
  const at = runEndedAt === undefined ? '' : ` at ${formatClock(runEndedAt)}`;
  switch (runStatus) {
    case 'done': return `The run finished${at}.`;
    case 'error': return `The run failed${at}.`;
    case 'aborted': return `The run was stopped${at}.`;
    case 'running': return 'The run still goes on.';
  }
}

/** What happened in a chat, by its summary. While it is written its lines shimmer where the words will stand. */
export function WhatHappened({ summary, awaiting = false }: { summary?: ThreadSummary; awaiting?: boolean }) {
  if (summary?.text) return <p className="motion-fade-in">{summary.text}</p>;
  if (!awaiting || (summary && summary.status !== 'pending')) return null;
  return (
    <div data-testid="what-happened-shimmer" aria-busy="true">
      <span className="sr-only">Summarizing</span>
      <SummaryShimmer widths={['100%', '94%', '58%']} />
    </div>
  );
}

interface ItemDetailsProps {
  item: AttentionItem;
  view: Pick<ItemView, 'note' | 'reason'>;
  now: number;
  summary?: ThreadSummary;
  summaryAwaited?: boolean;
  /** Says that the end of a command was in view, so that it may be allowed. */
  onCommandEnd?: () => void;
  /** The large form: words of 16 on 24. */
  large?: boolean;
}

/**
 * All that a decision rests on: the whole command with its warning or place, the reason of a failure, what
 * a proposal changes, the result or the note that stands for one, its links and measures, and what happened
 * in the chat.
 */
export function ItemDetails({ item, view, now, summary, summaryAwaited, onCommandEnd, large = false }: ItemDetailsProps) {
  const { kind, detail } = item;
  const failed = keyStateOf(item) === 'error';
  const place = kind === 'approval' ? placeOf(detail) : null;
  const run = runLine(item);
  // The lead question already shows its age beside the agent.
  const reason = !failed && !(large && kind === 'ask') && view.reason;
  const text = detail.evidence ?? detail.result?.trim();
  const changes = detail.changes ?? [];
  const links = detail.links ?? [];
  const next = failed ? nextRunWords(detail.nextRun, now) : undefined;
  return (
    <div data-testid="attention-evidence" className={cn('desk-details', large && 'is-large')}>
      {kind === 'approval' && detail.command && <CommandText key={detail.command} onEnd={onCommandEnd}>{detail.command}</CommandText>}
      {kind === 'approval' && detail.warning && <p>{detail.warning}</p>}
      {place && (
        <p className="type-small">Runs {place.cwd && <>in <code>{place.cwd}</code></>}{place.cwd && place.host && ' '}{place.host && <>on {place.host}</>}</p>
      )}
      {kind === 'review' && large && <p>Ready for your review.</p>}
      {detail.error && kind !== 'cron-recovered' && <p className={cn('desk-error', failed && 'text-red-text')}>{detail.error}</p>}
      {next && <p className="type-small">{next}</p>}
      {changes.length > 0 && <ul className="desk-changes">{changes.map((change) => <li key={change}>{change}</li>)}</ul>}
      {text && view.note && <p className="type-small">{view.note}</p>}
      {text && <ClampedText text={text} markdown />}
      {(reason || run || detail.measure || links.length > 0 || item.freshness !== 'live') && (
        <p className="desk-facts type-small">
          {reason && <span>{reason}</span>}
          {item.freshness !== 'live' && <span>This may be out of date.</span>}
          {run && <span>{run}</span>}
          {detail.measure && <span className="type-mono">{detail.measure}</span>}
          {links.map((link) => (
            <WordButton key={link.href} asChild tone="info"><a href={link.href} target="_blank" rel="noopener noreferrer">{link.label}</a></WordButton>
          ))}
        </p>
      )}
      <WhatHappened summary={summary} awaiting={summaryAwaited} />
    </div>
  );
}
