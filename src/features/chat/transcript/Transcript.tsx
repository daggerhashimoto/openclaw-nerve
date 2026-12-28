/**
 * The conversation as ruled turns. It takes a chat's messages and what is known of its run, and draws
 * them; it reads no chat of its own, so the Desk can show another chat with it beside the one in Chat.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import { daysFrom, formatDay } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import type { FailedTurn } from '../components/RetryTurn';
import type { ChatMsg } from '../types';
import type { QuotedMessage } from '../messageQuote';
import { holdsQuery } from '../useMessageSearch';
import { TranscriptEnvProvider, type TranscriptEnv } from './env';
import { restOnceDrawn } from './rest';
import { onlyAsks, type TranscriptRun, type TranscriptWaits } from './run';
import { TurnView } from './TurnView';
import { isAnswered, runningTurn, unheadedTurn, type Turn } from './turns';
import { isPinned } from './useMessagePins';
import { useTurnGroups, useTurns } from './useTurns';
import type { TurnSearch } from './Work';
import './transcript.css';

/** Words of a run stay this long after its end when its answer is still on the way, so nothing blinks. */
const HOLD_WORDS_MS = 1500;

const NO_KEYS: ReadonlySet<string> = new Set();

export interface TranscriptSearch {
  /** The words to mark; empty while nothing is searched. */
  query: string;
  /** The row the search stands at. */
  at: ChatMsg | null;
  /** Names this visit: a new one opens what holds the match again. */
  visit: string | null;
}

export interface TurnListProps {
  turns: readonly Turn[];
  env: TranscriptEnv;
  /** `pane` is the narrow form, for a column beside something else. */
  form?: 'column' | 'pane';
  /** The run on screen; null when nothing runs. */
  run?: TranscriptRun | null;
  plan?: SessionPlan | null;
  waits?: TranscriptWaits;
  search?: TranscriptSearch;
  /** The reply to put "New since you left" before. */
  newFrom?: ChatMsg;
  /** The last turn failed and can be sent again. */
  failedTurn?: FailedTurn | null;
  pins?: ReadonlySet<string>;
  /** Without it a turn has no Pin tool. */
  onPin?: (turn: Turn) => void;
  /** Without it a turn has no Quote tool. */
  onQuote?: (quote: QuotedMessage) => void;
}

/** The last words of a run that just ended, until its answer is among the rows. They stay with the turn they were in. */
function useHeldRun(run: TranscriptRun | null, turnKey: string | undefined): TranscriptRun | null {
  const last = useRef<{ run: TranscriptRun; turnKey?: string } | null>(null);
  const [held, setHeld] = useState<{ run: TranscriptRun; turnKey?: string } | null>(null);
  useLayoutEffect(() => {
    const before = last.current;
    if (run) {
      last.current = { run, turnKey };
      // eslint-disable-next-line react-hooks/set-state-in-effect -- it has to be back before this frame is painted
      setHeld(null);
    } else if (before) {
      last.current = null;
      if (before.run.text) setHeld({ turnKey: before.turnKey, run: { ...before.run, activityLog: [], retry: null } });
    }
  }, [run, turnKey]);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setHeld(null), HOLD_WORDS_MS);
    return () => clearTimeout(timer);
  }, [held]);
  return held && held.turnKey === turnKey ? held.run : null;
}

/** The turn a plan belongs to: the running one while its run goes on, else the one it was last written in. */
function turnOfPlan(turns: readonly Turn[], running: Turn | undefined, plan: SessionPlan | null | undefined): Turn | undefined {
  if (!plan) return undefined;
  if (running && !plan.over) return running;
  const { updatedAt } = plan.card ?? {};
  const settled = running ? turns.slice(0, turns.indexOf(running)) : turns;
  const before = updatedAt === undefined ? undefined : settled.filter((turn) => turn.at.getTime() <= updatedAt).at(-1);
  return before ?? settled.at(-1) ?? running;
}

export function TurnList({ turns: written, env, form = 'column', run = null, plan, waits, search, newFrom, failedTurn, pins = NO_KEYS, onPin, onQuote }: TurnListProps) {
  const [now] = useState(() => Date.now());
  const startedAt = run && !onlyAsks(run) ? run.startedAt ?? now : null;
  const turns = useMemo(() => {
    const own = startedAt === null ? null : unheadedTurn(written, startedAt);
    return own ? [...written, own] : written;
  }, [written, startedAt]);
  const target = runningTurn(turns);
  const held = useHeldRun(run, target?.key);
  // A run that only asked something has nothing to show under an answer that is there already
  const shownRun = run && target && isAnswered(target) && onlyAsks(run) ? null : run;
  const live = shownRun ?? (held && target && !isAnswered(target) && !target.rows.some((row) => row.stopped) ? held : null);
  const running = live ? target : undefined;
  const planned = turnOfPlan(turns, running, plan);
  // Messages sent meanwhile stand after the turn that says how the chat stands
  let standing = turns.length - 1;
  while (standing > 0 && turns[standing].parts.length === 0 && turns[standing] !== running) standing -= 1;

  // One object per turn that holds a match, the same as long as nothing about it changes
  const { query = '', at = null, visit = null } = search ?? {};
  const marks = useMemo(() => {
    const found = new Map<string, TurnSearch>();
    if (!query.trim()) return found;
    for (const turn of turns) {
      if (turn.rows.some((row) => holdsQuery(row, query))) found.set(turn.key, { query, at: null, reveal: null });
    }
    return found;
  }, [turns, query]);
  const matched = useMemo(() => {
    const turn = at ? turns.find((one) => one.rows.includes(at)) : undefined;
    return turn && { key: turn.key, search: { query, at, reveal: visit } };
  }, [turns, at, query, visit]);

  // In a pane that begins today nobody needs to be told the day
  const dayOf = ({ at: said }: Turn, i: number) => (form === 'pane' && i === 0 && daysFrom(said.getTime(), now) === 0 ? undefined : formatDay(said.getTime(), now));
  const groups = useTurnGroups(turns);
  const starts = groups.map((_, g) => groups.slice(0, g).reduce((sum, { turns: held }) => sum + held.length, 0));
  const drawn = (turn: Turn, i: number) => (
    <TurnView
      key={turn.key}
      turn={turn}
      first={i === 0}
      last={i >= standing}
      openedAt={now}
      day={i === 0 || turns[i - 1].day !== turn.day ? dayOf(turn, i) : undefined}
      run={turn === running ? live : null}
      plan={turn === planned ? plan : null}
      waits={i >= standing ? waits : undefined}
      search={matched?.key === turn.key ? matched.search : marks.get(turn.key)}
      newFrom={newFrom && turn.rows.includes(newFrom) ? newFrom : undefined}
      failedTurn={i === turns.length - 1 ? failedTurn : null}
      pinned={isPinned(turn, pins)}
      onPin={onPin}
      onQuote={onQuote}
    />
  );

  return (
    <TranscriptEnvProvider value={env}>
      <div className={cn('transcript', form === 'pane' && 'is-pane')}>
        {groups.map((group, g) => (
          <div key={group.id} ref={restOnceDrawn} className="turn-group">
            {group.turns.map((turn, i) => drawn(turn, starts[g] + i))}
          </div>
        ))}
      </div>
    </TranscriptEnvProvider>
  );
}

interface TranscriptProps extends Omit<TurnListProps, 'turns'> {
  messages: readonly ChatMsg[];
  steered?: ReadonlySet<string>;
  waiting?: ReadonlySet<string>;
}

/** The same from a chat's messages, for whoever needs no turns of their own. */
export function Transcript({ messages, steered, waiting, ...rest }: TranscriptProps) {
  return <TurnList turns={useTurns(messages, { steered, waiting })} {...rest} />;
}
