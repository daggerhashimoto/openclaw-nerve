/**
 * The day so far, for the Desk: the sentence at its top, what is done, and the chats that moved today.
 *
 * It is a projection of the board (buildBoard), the same derivation the rows above read: whose turn a chat
 * is and what fails come from there. The sentence is written by a model run, so it is asked for only while
 * the Desk is on screen, and only once every source has answered: a day read by half is never told as the
 * whole day.
 */

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { KanbanTask } from '@/features/kanban/types';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import type { GranularAgentState, Session } from '@/types';
import type { Board } from '../buildBoard';
import type { ReplyConfig } from '../replies';
import { summaryAwaited } from '../summaryShimmer';
import type { AttentionItem, SourceStatus } from '../types';
import { useAttentionSummaries, type ThreadSummary } from '../useAttentionSummaries';
import { useStableOrder } from '../useStableOrder';
import { wasSeen } from '../failureKeys';
import { buildDay, dayFacts, flattenChats, splitDeskChats, type ChatRow, type CronRunEntry, type DayRow, type DaySource } from './buildDay';
import { doneRows } from './doneRows';
import { useTodaySections, type TodaySection } from './todaySections';
import { useDaySummary } from './useDaySummary';
import { dayReading } from './dayReading';

/** The summaries route answers this many keys per request. */
const MAX_SUMMARY_KEYS = 50;
/** The sentence is asked for again this often while the Desk is on screen; cached answers cost nothing. */
const SUMMARY_REASK_MS = 5 * 60_000;

const FACT_NAMES: Record<DaySource, string> = { tasks: 'tasks', crons: 'crons', cronRuns: 'cron runs', sessions: 'sessions' };

export interface TodayInput {
  active: boolean;
  compact: boolean;
  now: number;
  tasks: KanbanTask[];
  crons: CronJob[];
  sources: { tasks: SourceStatus; crons: SourceStatus; sessions: SourceStatus };
  sessions: Session[];
  agentStatus: Record<string, GranularAgentState>;
  busyState: Record<string, boolean>;
  board: Board;
  /** Summaries for every chat today, from the board's one request, and the chats it asked for. */
  summaries: Record<string, ThreadSummary>;
  askedSummaries: ReadonlySet<string>;
  cronRuns: { runs: Record<string, CronRunEntry[]>; status: SourceStatus; partialJobs?: ReadonlySet<string>; missingJobs?: boolean };
  agentNames: ReadonlyMap<string, string>;
  replies: ReplyConfig;
  connected: boolean;
  offline: boolean;
  /** Changes on every Refresh. */
  refreshSignal: number;
  /** The phone has no room for the sentence, so nobody writes one for it. */
  summarize: boolean;
  /** Questions that wait. They are among the facts, and the chats they came from do not ask twice. */
  questions: readonly QuestionPrompt[];
  /** Every other source of the board has answered. */
  sourcesReady: boolean;
  /** The pointer is over the list: nothing in it may move. */
  held: boolean;
}

export interface Sentence {
  text?: string;
  /** No words yet, and some are on the way. */
  loading: boolean;
  /** The words are those of an earlier reading while new ones are written. */
  stale: boolean;
  at?: number;
  /** Nothing will fill its place. */
  none: boolean;
  /** Why it could not be written; empty when nobody said. */
  error?: string;
}

export function useToday(input: TodayInput) {
  const {
    active, compact, now, tasks, crons, sources, sessions, agentStatus, busyState, board, summaries, askedSummaries,
    cronRuns, agentNames, replies, connected, offline, refreshSignal, questions, sourcesReady, held,
  } = input;
  // It is written by a turn of an agent; a gateway without those has no sentence
  const agentAbsent = useGatewayLacks('agent');
  const summarize = input.summarize && !agentAbsent;

  const daySources = useMemo<Record<DaySource, SourceStatus>>(
    () => ({ tasks: sources.tasks, crons: sources.crons, cronRuns: cronRuns.status, sessions: sources.sessions }),
    [sources.tasks, sources.crons, sources.sessions, cronRuns.status],
  );
  const day = useMemo(() => buildDay({
    now, tasks, crons, cronRuns: cronRuns.runs, partialJobs: cronRuns.partialJobs, missingJobs: cronRuns.missingJobs,
    sessions, agentStatus, busyState, chatStates: board.chats, failingItems: board.failingNow, summaries, agentNames, sources: daySources,
  }), [now, tasks, crons, cronRuns.runs, cronRuns.partialJobs, cronRuns.missingJobs, sessions, agentStatus, busyState, board, summaries, agentNames, daySources]);

  // ─── The sentence ─────────────────────────────────────────────────────────
  const asks = active && summarize;
  const facts = useMemo(() => {
    const every = Object.keys(daySources) as DaySource[];
    if (!asks || !sourcesReady || every.some((source) => daySources[source].state === 'loading')) return null;
    // What was marked as seen still stands failed, but it is no news for the sentence
    const seen = new Set(board.brief.seen.blocked.map(({ key }) => key));
    const failing = new Set(board.failingNow.filter((item) => !wasSeen(item, seen)).map(({ detail }) => detail.sessionKey));
    const settled = (rows: ChatRow[]): ChatRow[] => rows.map((row) => ({
      ...row, failing: row.failing && failing.has(row.key), children: settled(row.children), finished: settled(row.finished),
    }));
    const asked = questions.map((prompt): AttentionItem => {
      const ownerId = prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
      return {
        key: `question:${prompt.id}`, source: 'asks', sourceId: prompt.id, kind: 'ask', section: 'decide',
        title: (ownerId && (agentNames.get(ownerId) ?? ownerId)) || 'An agent',
        ownerId, updatedAt: prompt.createdAtMs, deadline: prompt.expiresAtMs, priority: 'high', freshness: 'live', open: null,
        detail: { ask: prompt.questions.map(({ question }) => question.trim()).filter(Boolean).join(' / ') || 'Agent question', sessionKey: prompt.sessionKey },
      };
    });
    const chatsAsked = new Set(questions.flatMap(({ sessionKey }) => (sessionKey ? [sessionKey] : [])));
    const waiting = board.lanes.waiting.filter((item) => !(item.kind === 'ask' && chatsAsked.has(item.detail.sessionKey ?? '')));
    const missing = every.filter((source) => daySources[source].state === 'error').map((source) => FACT_NAMES[source]);
    const unseen = day.failing.filter((row) => !(row.item && wasSeen(row.item, seen)));
    return dayFacts({ ...day, failing: unseen, chats: settled(day.chats) }, missing, [...asked, ...waiting], agentNames);
  }, [asks, sourcesReady, daySources, board, day, questions, agentNames]);
  const generated = useDaySummary({ active: asks, facts, signal: `${refreshSignal}|${Math.floor(now / SUMMARY_REASK_MS)}` });
  const summary = dayReading(generated, facts);
  const text = summarize ? summary?.text : undefined;
  // Waiting on sources is not a summary request. The Desk already names those sources.
  const loading = facts !== null && connected && !offline && !text && (!summary || summary.status === 'pending');
  const sentence = useMemo<Sentence>(() => ({
    text,
    loading,
    stale: Boolean(text) && (summary?.status === 'pending' || Boolean(summary?.stale)),
    at: summary?.updatedAt,
    none: !text && !loading,
    error: summary?.status === 'error' && (connected || Boolean(summary.error)) ? summary.error ?? '' : undefined,
  }), [loading, connected, text, summary]);

  // ─── The lists ────────────────────────────────────────────────────────────
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const done = useMemo(() => doneRows(day), [day]);
  // What fails or waits stands above and what works beside; the rest of the day's chats are here
  const earlier = useMemo(() => splitDeskChats(day.chats).earlier, [day.chats]);
  const chats = useMemo(() => flattenChats(earlier), [earlier]);

  // The order holds while a row is open or the pointer is over the lists
  const present = useMemo(() => new Set([
    ...[...done, ...day.cronsOk].map(({ key }) => `done:${key}`), ...chats.map(({ key }) => `chat:${key}`),
  ]), [done, day.cronsOk, chats]);
  const holding = held || [...expanded].some((key) => present.has(key));
  const orders = useMemo(() => ({ done: `live:${done.map(({ key }) => key).join('|')}`, chats: `live:${earlier.map(({ key }) => key).join('|')}` }), [done, earlier]);
  const [frozen, setFrozen] = useState<typeof orders | null>(null);
  if (holding && !frozen) setFrozen(orders);
  if (!holding && frozen) setFrozen(null);
  const doneOrder = useStableOrder<DayRow>(done, (frozen ?? orders).done);
  const chatOrder = useStableOrder<ChatRow>(earlier, (frozen ?? orders).chats);

  // What came in while the order was held stands at the end, and says that it is new
  const late = useMemo(() => new Set([...doneOrder.newKeys, ...chatOrder.newKeys]), [doneOrder.newKeys, chatOrder.newKeys]);

  const toggle = useCallback((key: string) => {
    setExpanded((before) => {
      const next = new Set(before);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  // The chats' summaries come with the board. An open row whose chat is not among them asks for its own.
  const keys = useMemo(
    () => [...new Set(done.flatMap((row) => (expanded.has(`done:${row.key}`) && row.sessionKey && !summaries[row.sessionKey] ? [row.sessionKey] : [])))].slice(0, MAX_SUMMARY_KEYS),
    [done, expanded, summaries],
  );
  const ended = useSyncExternalStore(replies.store.subscribe, () => keys.map((key) => replies.store.get(key)?.endedAt ?? '').join('|'));
  const own = useAttentionSummaries({ active, sessionKeys: keys, signal: `${refreshSignal}|${ended}` });
  const summaryOf = useCallback((key: string | undefined) => (key ? summaries[key] ?? own[key] : undefined), [summaries, own]);
  const awaited = useCallback(
    (key: string | undefined) => !offline && Boolean(key) && summaryAwaited(summaries[key!] ?? own[key!], askedSummaries.has(key!) || keys.includes(key!)),
    [offline, summaries, own, askedSummaries, keys],
  );

  const sections = useTodaySections(compact);
  const { set: openSection } = sections;
  const show = useCallback((section: TodaySection) => openSection(section, true), [openSection]);
  const [allDone, setAllDone] = useState(false);

  // Which row a message went from, per chat, so that only that row shows its answer
  const [sentFrom, setSentFrom] = useState<Record<string, string>>({});
  const markSent = useCallback((sessionKey: string, rowKey: string) => setSentFrom((before) => ({ ...before, [sessionKey]: rowKey })), []);

  const [shown, setShown] = useState(active);
  if (shown !== active) {
    setShown(active);
    if (!active) setAllDone(false);
  }

  return {
    day, daySources, sentence,
    done: doneOrder.items, chats: chatOrder.items, chatCount: chats.length,
    late,
    expanded, toggle, summaryOf, awaited, sections, show, allDone, setAllDone, sentFrom, markSent,
  };
}

export type Today = ReturnType<typeof useToday>;
