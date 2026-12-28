import { memo, useMemo, useState } from 'react';
import { Check, Copy, Pin, Quote } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { RuleNode } from '@/components/ui/Diamond';
import { ToolButton } from '@/components/ui/ToolButton';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import type { PaneState } from '@/lib/paneState';
import { formatClock, formatDay, formatDuration } from '@/lib/timeWords';
import { RetryTurn, type FailedTurn } from '../components/RetryTurn';
import type { ChatMsg } from '../types';
import { buildQuotedTurn, canQuoteTurn, type QuotedMessage } from '../messageQuote';
import { holdsQuery } from '../useMessageSearch';
import { AskHead } from './AskHead';
import { Answer, ArrivingAnswer } from './Answer';
import { DividerLine } from './DividerLine';
import { useTranscriptEnv } from './env';
import { handedBy, type Handed } from './handed';
import { LineRow } from './LineRow';
import { PausedPlan } from './PlanSteps';
import { restOnceDrawn } from './rest';
import { reportsFailure, rowKey } from './rows';
import type { TranscriptRun, TranscriptWaits } from './run';
import { stepsOf } from './steps';
import { turnAsMarkdown, workKey, type Turn, type TurnPart } from './turns';
import { Work, type TurnSearch } from './Work';

interface TurnViewProps {
  turn: Turn;
  /** A rule and a node stand above every turn but the first. */
  first: boolean;
  last: boolean;
  /** The day in words, above the first turn of each day. */
  day?: string;
  /** Epoch ms when the chat was opened, to know which year is this one. */
  openedAt: number;
  run?: TranscriptRun | null;
  plan?: SessionPlan | null;
  waits?: TranscriptWaits;
  search?: TurnSearch;
  /** The reply the operator has not seen yet: it starts here. */
  newFrom?: ChatMsg;
  failedTurn?: FailedTurn | null;
  pinned: boolean;
  onPin?: (turn: Turn) => void;
  onQuote?: (quote: QuotedMessage) => void;
}

/** A row that is not marked as the end of a run, in a turn whose run goes on: words between two calls. */
function isOnTheWay({ row }: TurnPart & { kind: 'answer' }): boolean {
  return !row.terminalRunId && !row.liveFinal && !row.delivered && !row.charts?.length && !row.images?.length && !row.extractedImages?.length;
}

/** The parts of a turn while a run adds to it, and which of them is the work it adds to. */
function partsWithRun(turn: Turn): { parts: TurnPart[]; live: string } {
  const parts = [...turn.parts];
  let at = parts.length - 1;
  while (at >= 0 && parts[at].kind === 'line') at -= 1;
  const tail = parts[at];
  if (tail?.kind === 'answer' && isOnTheWay(tail)) {
    const before = parts[at - 1];
    if (before?.kind === 'work') {
      parts.splice(at - 1, 2, { ...before, rows: [...before.rows, tail.row], elapsed: null });
      return { parts, live: before.key };
    }
    const key = workKey(parts.slice(0, at));
    parts.splice(at, 1, { kind: 'work', key, rows: [tail.row], elapsed: null });
    return { parts, live: key };
  }
  if (tail?.kind === 'work') return { parts, live: tail.key };
  const key = workKey(parts);
  return { parts: [...parts, { kind: 'work', key, rows: [], elapsed: null }], live: key };
}

const DELIVERED: Record<NonNullable<ChatMsg['delivery']>['from'], string> = {
  agent: 'From another agent', subagent: 'From a helper', cron: 'From a cron', post: 'Sent on its own',
};

const NONE: readonly Handed[] = [];

/** For each part, the chats that were started between the answer before it and itself, when it is an answer. */
function cardsOf(parts: readonly TurnPart[]): (readonly Handed[])[] {
  const cards: (readonly Handed[])[] = [];
  let since: Handed[] = [];
  for (const part of parts) {
    if (part.kind === 'work') since = [...since, ...stepsOf(part.rows).flatMap((step) => handedBy(step.call, step.result) ?? [])];
    cards.push(part.kind === 'answer' && since.length > 0 ? since : NONE);
    if (part.kind === 'answer') since = [];
  }
  return cards;
}

/** Where a message came from that nobody asked for here. */
function CameFrom({ row }: { row: ChatMsg }) {
  const { describeParty, onOpenSession, sessionKey } = useTranscriptEnv();
  const { delivery } = row;
  if (!delivery || delivery.from === 'post') return null;
  const party = delivery.sessionKey ? describeParty?.({ sessionKey: delivery.sessionKey, sessionLabel: delivery.name }) : undefined;
  const words = party ? `From ${party.name}${party.chat ? `, ${party.chat}` : ''}` : delivery.name ? `From ${delivery.name}` : DELIVERED[delivery.from];
  const from = delivery.sessionKey;
  return (
    <p className="turn-under">
      {from && party?.listed && from !== sessionKey && onOpenSession
        ? <button type="button" className="turn-from reach" onClick={() => onOpenSession(from)}>{words}</button>
        : words}
    </p>
  );
}

/** How the turn stands, for the key beside it. */
function stateOf(turn: Turn, last: boolean, run: TranscriptRun | null | undefined, waits: TranscriptWaits | undefined): PaneState {
  if (run) return waits?.asks || waits?.commands?.some(({ state }) => state === 'waiting') ? 'operator' : 'live';
  const end = turn.parts.at(-1);
  return last && end?.kind === 'line' && end.row.role === 'system' && !end.row.isSystemNotification && reportsFailure(end.row) ? 'error' : 'off';
}

export const TurnView = memo(function TurnView({ turn, first, last, day, openedAt, run, plan, waits, search, newFrom, failedTurn, pinned, onPin, onQuote }: TurnViewProps) {
  const { agentName, agentLetters, agentId } = useTranscriptEnv();
  const { parts, live } = useMemo(() => (run ? partsWithRun(turn) : { parts: turn.parts, live: null }), [run, turn]);
  const queryFor = (row: ChatMsg) => (search && holdsQuery(row, search.query) ? search.query : undefined);
  const revealAt = (row: ChatMsg) => (search?.at === row ? search.reveal : null);
  const { ask } = turn;
  const time = turn.at.getTime();
  // An answer without work has no line to say how long it took
  const took = turn.parts.find((part) => part.kind === 'answer' && part.elapsed !== null);
  const when = `${formatDay(time, openedAt)}, ${formatClock(time)}${took?.kind === 'answer' && took.elapsed !== null ? `. Answered in ${formatDuration(took.elapsed)}` : ''}`;
  const hasReply = parts.some((part) => part.kind !== 'line');
  // The chats that were started before an answer stand in it. The same list each time, so that it is not drawn again.
  const handedTo = useMemo(() => cardsOf(parts), [parts]);

  const drawn = parts.map((part, i) => {
    if (part.kind === 'line') return <LineRow key={part.key} row={part.row} turnAt={turn.at} searchQuery={queryFor(part.row)} reveal={revealAt(part.row)} />;
    const id = `${turn.key}/${part.key}`;
    if (part.kind === 'work') {
      const next = parts[i + 1];
      const isNew = next?.kind === 'answer' && next.row === newFrom;
      return (
        <div key={part.key} className="turn-work" data-work={id} data-live={part.key === live ? '' : undefined}>
          {isNew && <DividerLine label="New since you left" />}
          <Work id={id} rows={part.rows} elapsed={part.elapsed} last={last && !parts.slice(i + 1).some((after) => after.kind === 'work')} followed={parts.slice(i + 1).some((after) => after.kind !== 'line')}
            run={part.key === live ? run : null} plan={part.key === live ? plan : null} waits={last || part.key === live ? waits : undefined} search={search} />
        </div>
      );
    }
    const before = parts[i - 1];
    return (
      <div key={part.key} className="turn-answer" data-new-reply={part.row === newFrom ? '' : undefined}>
        {part.row === newFrom && before?.kind !== 'work' && <DividerLine label="New since you left" />}
        <Answer row={part.row} handed={handedTo[i]} searchQuery={queryFor(part.row)} />
        {part.row.delivery && <CameFrom row={part.row} />}
      </div>
    );
  });

  return (
    <>
      {day ? <DividerLine label={day} day under={!first} /> : !first && <div className="turn-rule"><RuleNode className="center-node turn-node" /></div>}
      <article ref={restOnceDrawn} className="turn" data-turn={turn.key}>
        <div className="turn-side">
          <time className="type-mono turn-time" dateTime={turn.at.toISOString()} title={when}>{formatClock(time)}</time>
          {ask?.pending && <span className="type-small">Sending</span>}
          {ask?.failed && !ask.unconfirmed && <span className="type-small text-red-text">Not sent</span>}
        </div>
        {ask && <div className="turn-head" data-row-key={rowKey(ask)}><AskHead row={ask} searchQuery={queryFor(ask)} reveal={revealAt(ask)} /></div>}
        {(hasReply || run) && <AgentKey className="turn-key" name={agentName} letters={agentLetters} agentId={agentId} state={stateOf(turn, last, run, waits)} />}
        {(parts.length > 0 || run || plan || failedTurn) && (
          <div className="turn-reply">
            {drawn}
            {run && <ArrivingAnswer text={run.text} />}
            {failedTurn && <RetryTurn key={failedTurn.key} turn={failedTurn} />}
            {plan && (!run || plan.over) && <PausedPlan plan={plan} />}
          </div>
        )}
        {(onPin || onQuote) && <TurnTools turn={turn} agentName={agentName} pinned={pinned} onPin={onPin} onQuote={onQuote} busy={Boolean(run)} />}
      </article>
    </>
  );
});

function TurnTools({ turn, agentName, pinned, onPin, onQuote, busy }: { turn: Turn; agentName: string; pinned: boolean; onPin?: (turn: Turn) => void; onQuote?: (quote: QuotedMessage) => void; busy: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(turnAsMarkdown(turn));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      console.warn('Clipboard copy failed', error);
    }
  };
  const answered = turn.parts.some((part) => part.kind === 'answer');
  const quotable = Boolean(onQuote && !busy && canQuoteTurn(turn));
  return (
    <div className="turn-tools" data-shown={copied || undefined}>
      {onQuote && quotable && (
        <ToolButton
          icon={Quote}
          label={answered ? 'Quote the reply' : 'Quote what was asked'}
          onClick={() => {
            const quote = buildQuotedTurn(turn, agentName);
            if (quote) onQuote(quote);
          }}
        />
      )}
      <ToolButton icon={copied ? Check : Copy} label={copied ? 'Copied' : answered ? 'Copy the reply' : 'Copy what was asked'} onClick={() => void copy()} />
      {onPin && !busy && <ToolButton icon={Pin} label={pinned ? 'Unpin this' : 'Pin this'} pressed={pinned} onClick={() => onPin(turn)} />}
    </div>
  );
}
