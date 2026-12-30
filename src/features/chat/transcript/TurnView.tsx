import { memo, useContext, useMemo, useState } from 'react';
import { Check, Copy, Pin, Quote, Reply } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { RuleNode } from '@/components/ui/Diamond';
import { ToolButton } from '@/components/ui/ToolButton';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import type { PaneState } from '@/lib/paneState';
import { formatClock, formatDay, formatDuration } from '@/lib/timeWords';
import { RetryTurn, type FailedTurn } from '../components/RetryTurn';
import { replyContext, selectedWords } from '../messageActions';
import { isSubagentSessionKey } from '@/features/sessions/sessionKeys';
import type { ChatMsg } from '../types';
import { holdsQuery } from '../useMessageSearch';
import { AgentAttribution } from './AgentAttribution';
import { AskHead } from './AskHead';
import { Answer, ArrivingAnswer } from './Answer';
import { DividerLine } from './DividerLine';
import { ComposeLocked, useTranscriptEnv } from './env';
import { handedBy, type Handed } from './handed';
import { LineRow } from './LineRow';
import { PausedPlan } from './PlanSteps';
import { restOnceDrawn } from './rest';
import { askOf, reportsFailure, rowKey } from './rows';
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
  const { delivery } = row;
  if (!delivery || delivery.from === 'post') return null;
  const who = delivery.sessionKey ? { sessionKey: delivery.sessionKey, sessionLabel: delivery.name } : undefined;
  return <AgentAttribution who={who} fallback={delivery.name ? `From ${delivery.name}` : DELIVERED[delivery.from]} />;
}

/** How the turn stands, for the key beside it. */
function stateOf(turn: Turn, last: boolean, run: TranscriptRun | null | undefined, waits: TranscriptWaits | undefined): PaneState {
  if (run) return waits?.asks || waits?.commands?.some(({ state }) => state === 'waiting') ? 'operator' : 'live';
  const end = turn.parts.at(-1);
  return last && end?.kind === 'line' && end.row.role === 'system' && !end.row.isSystemNotification && reportsFailure(end.row) ? 'error' : 'off';
}

/** Written by the person at this screen. Crons, other agents and the task a helper starts with stand on the left. */
function isOwn(ask: ChatMsg | null | undefined, first: boolean, sessionKey: string | undefined): boolean {
  if (!ask || ask.agentMessage || askOf(ask).cron) return false;
  return !(first && sessionKey && isSubagentSessionKey(sessionKey));
}

export const TurnView = memo(function TurnView({ turn, first, last, day, openedAt, run, plan, waits, search, newFrom, failedTurn, pinned, onPin }: TurnViewProps) {
  const { agentName, agentLetters, agentId, sessionKey } = useTranscriptEnv();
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
        <MessageTools row={part.row} />
      </div>
    );
  });

  return (
    <>
      {day ? <DividerLine label={day} day under={!first} /> : !first && <div className="turn-rule"><RuleNode className="center-node turn-node" /></div>}
      <article ref={restOnceDrawn} className="turn" data-turn={turn.key} data-own={isOwn(ask, first, sessionKey) ? '' : undefined}>
        <div className="turn-side">
          <time className="type-mono turn-time" dateTime={turn.at.toISOString()} title={when}>{formatClock(time)}</time>
          {ask?.pending && <span className="type-small">Sending</span>}
          {ask?.failed && !ask.unconfirmed && <span className="type-small text-red-text">Not sent</span>}
        </div>
        {ask && (
          <div className="turn-head" data-row-key={rowKey(ask)}>
            <AskHead row={ask} searchQuery={queryFor(ask)} reveal={revealAt(ask)} />
            <MessageTools row={ask} prompt />
          </div>
        )}
        {(hasReply || run) && <AgentKey className="turn-key" name={agentName} letters={agentLetters} agentId={agentId} state={stateOf(turn, last, run, waits)} />}
        {(parts.length > 0 || run || plan || failedTurn) && (
          <div className="turn-reply">
            {drawn}
            {run && <ArrivingAnswer text={run.text} />}
            {failedTurn && <RetryTurn key={failedTurn.key} turn={failedTurn} />}
            {plan && (!run || plan.over) && <PausedPlan plan={plan} />}
          </div>
        )}
        {onPin && <TurnTools turn={turn} pinned={pinned} onPin={onPin} busy={Boolean(run)} />}
      </article>
    </>
  );
});

const MessageTools = memo(function MessageTools({ row, prompt = false }: { row: ChatMsg; prompt?: boolean }) {
  const { agentName, describeParty, onCompose } = useTranscriptEnv();
  const composeLocked = useContext(ComposeLocked);
  if (!onCompose || row.questionSummary || row.streaming || row.pending || row.isThinking) return null;
  const ask = prompt ? askOf(row) : null;
  const text = ask ? ask.text : row.rawText;
  if (!text.trim()) return null;

  const sender = () => {
    if (row.agentMessage) return describeParty?.(row.agentMessage).name ?? row.agentMessage.sessionLabel ?? 'Another agent';
    if (ask) return ask.cron ? ask.cron.name || 'Cron' : 'You';
    const from = row.delivery;
    if (!from || from.from === 'post') return agentName;
    const party = from.sessionKey && describeParty?.({ sessionKey: from.sessionKey, sessionLabel: from.name });
    return (party && party.name) || from.name || (from.from === 'cron' ? 'Cron' : from.from === 'subagent' ? 'Helper' : 'Another agent');
  };
  return (
    <div className="turn-message-tools">
      <ToolButton icon={Reply} label="Reply" disabled={composeLocked}
        onClick={() => onCompose({ kind: 'reply', reply: replyContext(sender(), text) })} />
      <ToolButton icon={Quote} label="Quote" disabled={composeLocked}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          const message = event.currentTarget.closest(prompt ? '.turn-head' : '.turn-answer');
          const body = message?.querySelector(prompt ? '.turn-ask' : '.turn-body');
          onCompose({ kind: 'quote', text: selectedWords(body ?? null) ?? text });
        }} />
    </div>
  );
});

function TurnTools({ turn, pinned, onPin, busy }: { turn: Turn; pinned: boolean; onPin: (turn: Turn) => void; busy: boolean }) {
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
  return (
    <div className="turn-tools" data-shown={copied || undefined}>
      <ToolButton icon={copied ? Check : Copy} label={copied ? 'Copied' : answered ? 'Copy the reply' : 'Copy what was asked'} onClick={() => void copy()} />
      {!busy && <ToolButton icon={Pin} label={pinned ? 'Unpin this' : 'Pin this'} pressed={pinned} onClick={() => onPin(turn)} />}
    </div>
  );
}
