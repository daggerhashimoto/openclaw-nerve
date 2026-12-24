import type { ReactNode, Ref } from 'react';
import { ChevronsDownUp, ChevronsUpDown, RefreshCw } from 'lucide-react';
import { Keycap } from '@/components/ui/Keycap';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { formatClock, formatDay } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import type { SinceClause, SinceLine } from '../sinceLine';
import { SummaryShimmer } from '../textBits';
import { startOfWorkingDay } from '../today/buildDay';
import type { Sentence } from '../today/useToday';
import { useDeskEnv } from './deskEnv';

interface DeskHeadProps {
  now: number;
  sentence: Sentence;
  /** What changed while nobody looked. It stands in the place of the sentence until Done. */
  since: SinceLine | null;
  onSince: (clause: SinceClause) => void;
  onSinceDone: () => void;
  /** The sentence is put away; the head is one line then. */
  hidden: boolean;
  onHide: (hidden: boolean) => void;
  /** Everything on the Desk was read at this time. */
  asOf: number | undefined;
  /** The sources are being read again. */
  reading: boolean;
  offline: boolean;
  onRefresh: () => void;
  keysOpen: boolean;
  onKeys: () => void;
  /** Notes on what could not be read. */
  children?: ReactNode;
  headline?: Ref<HTMLHeadingElement>;
}

/** The top of the Desk: the date, the day in a sentence, when it was read, and how to read it again. */
export function DeskHead({
  now, sentence, since, onSince, onSinceDone, hidden, onHide, asOf, reading, offline, onRefresh, keysOpen, onKeys, children, headline,
}: DeskHeadProps) {
  const { compact } = useDeskEnv();
  const nothing = !since && sentence.none;
  const day = formatDay(startOfWorkingDay(now), now);
  const shown = !hidden && !nothing;
  let words: ReactNode = null;
  if (since) {
    words = (
      <span data-testid="attention-since-line">
        {`${since.lead}: `}
        {since.clauses.map((clause, i) => <span key={clause.text}>{i > 0 && ', '}<WordButton tone="ink" onClick={() => onSince(clause)}>{clause.text}</WordButton></span>)}
        {'. '}
        <WordButton className="desk-since-done" onClick={onSinceDone}>Done</WordButton>
      </span>
    );
  } else if (sentence.text) {
    words = <span data-testid="today-paragraph" data-stale={sentence.stale || undefined} className={cn('motion-fade-in', sentence.stale && 'text-muted-foreground')}>{sentence.text}</span>;
  } else if (sentence.loading) {
    words = (
      <span data-testid="today-paragraph-shimmer">
        <span className="sr-only" role="status">Summarizing the day</span>
        <SummaryShimmer widths={compact ? ['100%', '96%', '54%'] : ['100%', '61%']} />
      </span>
    );
  }
  const at = !since && sentence.at !== undefined && sentence.text ? sentence.at : asOf;
  return (
    <header className="desk-head paper-wash" data-plain={!shown || !words || undefined}>
      <div className="desk-head-words">
        {shown && words ? (
          <>
            <p className="type-small">{day}</p>
            <h1 id="attention-headline" ref={headline} tabIndex={-1} aria-label={sentence.loading && !since ? day : undefined} className="type-question desk-sentence">{words}</h1>
          </>
        ) : <h1 id="attention-headline" ref={headline} tabIndex={-1} className="type-small">{day}</h1>}
        {children}
      </div>
      <div className="desk-head-tools">
        {!nothing && !compact && (
          <ToolButton
            icon={hidden ? ChevronsUpDown : ChevronsDownUp}
            label={hidden ? 'Show the day’s sentence' : 'Hide the day’s sentence'}
            aria-expanded={!hidden}
            data-testid="attention-brief-toggle"
            className={cn(!hidden && 'desk-head-hide')}
            onClick={() => onHide(!hidden)}
          />
        )}
        {at !== undefined && <span className="type-mono desk-as-of">as of {formatClock(at)}</span>}
        <ToolButton icon={RefreshCw} label="Refresh" aria-busy={reading || undefined} disabled={offline} className={cn(reading && 'desk-reading')} onClick={onRefresh} />
        {!compact && (
          <button type="button" className="tool" aria-label="Keyboard shortcuts" title="Keyboard shortcuts" aria-haspopup="dialog" aria-expanded={keysOpen} onClick={onKeys}><Keycap>?</Keycap></button>
        )}
      </div>
    </header>
  );
}
