import { ChevronRight } from 'lucide-react';
import { Lamp } from '@/components/ui/Lamp';
import { formatClock } from '@/lib/timeWords';
import { decodeHtmlEntities } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { SearchHighlight } from '../components/SearchHighlight';
import { ShowMoreButton } from '../components/ShowMoreButton';
import type { ChatMsg } from '../types';
import { useTranscriptEnv } from './env';
import { Reading } from './Reading';
import { reportsFailure, rowKey } from './rows';
import { useDisclosure } from './useDisclosure';

/** The start of a system row, without the marks of a heading or a fence. */
function firstWords(text: string): string {
  const line = text.split('\n').find((part) => part.trim()) ?? text;
  return decodeHtmlEntities(line.replace(/^#+\s*/, '').replace(/```\w*/g, '').trim());
}

/** One line at 13 in a turn: a notice, a system or event row, a question nobody answered. */
interface LineRowProps {
  row: ChatMsg;
  /** The time beside the turn; a line from another minute says its own. */
  turnAt: Date;
  searchQuery?: string;
  reveal: string | null;
}

export function LineRow({ row, turnAt, searchQuery, reveal }: LineRowProps) {
  if (row.questionSummary) {
    return row.questionSummary.questions.map((question) => (
      <p key={question.questionId} data-row-key={question === row.questionSummary?.questions[0] ? rowKey(row) : undefined} className="turn-line">
        <span className="min-w-0"><span className="text-foreground"><SearchHighlight text={question.question} query={searchQuery} /></span> <span className="whitespace-nowrap">not answered</span></span>
      </p>
    ));
  }
  return <SystemLine row={row} turnAt={turnAt} searchQuery={searchQuery} reveal={reveal} />;
}

function SystemLine({ row, turnAt, searchQuery, reveal }: LineRowProps) {
  const { onShowMore } = useTranscriptEnv();
  const { open, toggle } = useDisclosure(false, reveal);
  const failed = reportsFailure(row);
  const notice = Boolean(row.isSystemNotification);
  const time = formatClock(row.timestamp.getTime());
  const label = notice ? row.systemLabel || 'Notice' : firstWords(row.rawText);
  // The words of a failure are all there is to go by, so they are never cut
  const opens = notice || (!failed && (row.rawText.trim().includes('\n') || label.length > 90 || Boolean(row.cutShort)));
  const words = (
    <>
      {(notice || failed) && <Lamp state={failed ? 'error' : 'off'} label={failed ? 'Failed' : undefined} />}
      <span className={cn('min-w-0', opens ? 'truncate' : 'whitespace-pre-wrap [overflow-wrap:anywhere]', failed && 'text-red-text')}>
        <SearchHighlight text={opens ? label : row.rawText.trim()} query={searchQuery} />
      </span>
      {notice && time !== formatClock(turnAt.getTime()) && <span className="type-mono shrink-0">{time}</span>}
    </>
  );
  if (!opens) return <p data-row-key={rowKey(row)} role={failed ? 'alert' : undefined} className="turn-line">{words}</p>;
  return (
    <div data-row-key={rowKey(row)}>
      <button type="button" className="turn-line" aria-expanded={open} onClick={toggle}>
        {words}
        <ChevronRight className="work-arrow" data-open={open || undefined} aria-hidden="true" />
      </button>
      {open && (
        <div className="turn-line-text">
          {notice || row.plainText
            ? <div className="step-text" tabIndex={0} role="group" aria-label="All of it"><pre className="step-result"><SearchHighlight text={row.rawText} query={searchQuery} /></pre></div>
            : <Reading text={row.rawText} searchQuery={searchQuery} />}
          {row.cutShort && onShowMore && <ShowMoreButton onShowMore={() => onShowMore(row)} />}
        </div>
      )}
    </div>
  );
}
