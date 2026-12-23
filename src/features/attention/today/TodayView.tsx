/**
 * Today: the operator's day so far, beside the Now board in the Attention view. A heading, one
 * quiet line of facts that filter or jump to their rows, and a short model-written paragraph
 * that leads with what waits and what failed; then the board's grid: Chats today in the wide
 * column, and Failing and Done today in the rail.
 *
 * Today is a projection of the board (buildBoard), the same derivation Now reads: whose turn
 * each chat is, what is failing and every count come from it, and so do the summaries.
 *
 * Chats today come by turn: waiting on the operator first, then working, then by recency, a
 * family in its most urgent member's place. Each row says what it is about (the question its
 * agent asked, or the first sentence of its "What happened", whole) and whose turn it is.
 * Subagents sit under their parent; the runs that finished fine fold into one quiet line.
 *
 * Failing holds the board's failing lane, each with its main action. Done today is a timeline,
 * strictly newest first: tasks (with the pull requests they merged) and cron failures that
 * recovered, then the day's execution counts folded into one line. Finished rows keep a
 * dark pane; the agent's hue is on its name only.
 *
 * Writes are the operator's own: Run now and Pause through Now's item actions, and Reply, Nudge
 * or Ask into a session through the board's reply store. Sources fail on their own and are
 * named. Open rows and the filter live while the view is mounted; open sections are remembered
 * per browser. While any row is open the order is frozen (useStableOrder).
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { dayHeading, dayWord } from './dayHeading';
import { ChevronRight } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import type { KanbanTask } from '@/features/kanban/types';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { agentOfJob } from '@/features/workspace/cronForm';
import { RunSteps } from '@/features/workspace/crons/RunSteps';
import { stepContextOf } from '@/features/workspace/crons/cronWords';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { useAgentHues, nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import type { GranularAgentState, Session } from '@/types';
import { formatClock, formatDayClock } from '../briefCopy';
import { Clocked, DotRow, NewTag, SummaryShimmer } from '../textBits';
import { ClampedText, WhatHappened } from '../AttentionCard';
import { ActionButton, ActionError, ActionStrip } from '../AttentionActions';
import { ReplyButton, ReplyField, ReplyPanel, type ReplyConfig } from '../AttentionReply';
import { TEXT_BUTTON, variantClass } from '../actionStyles';
import { openLabel } from '../itemPresentation';
import { channelName } from '../sessionNames';
import { useInlineReply } from '../useInlineReplies';
import { useAttentionSummaries, type ThreadSummary } from '../useAttentionSummaries';
import { gistShimmerWidth, summaryAwaited } from '../summaryShimmer';
import { useItemActions, type AttentionActionsConfig } from '../useAttentionActions';
import { scrollBehavior } from '../useBoardKeys';
import { useStableOrder } from '../useStableOrder';
import type { AttentionItem, OpenTarget, SourceStatus } from '../types';
import type { Board } from '../buildBoard';
import {
  buildDay,
  dayFacts,
  firstSentence,
  flattenChats,
  splitDeskChats,
  type ChatRow,
  type CronRunEntry,
  type ReceiptCounts,
  type DayRow,
  type DaySource,
  type ReplyTarget,
} from './buildDay';
import { useDaySummary } from './useDaySummary';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { useTodaySections, type TodaySection } from './todaySections';

const SOURCE_NAMES: Record<DaySource, string> = {
  tasks: 'Tasks',
  crons: 'Crons',
  cronRuns: 'Cron runs',
  sessions: 'Sessions',
};
const SECTION_SOURCES: Record<TodaySection, DaySource[]> = {
  failing: [],
  done: ['tasks', 'crons', 'cronRuns'],
  chats: ['sessions'],
  earlier: ['sessions'],
};
/** The summaries route answers this many keys per request. */
export const MAX_SUMMARY_KEYS = 50;
/** The paragraph is asked again this often while the view is open; cached answers are cheap. */
const SUMMARY_REASK_MS = 5 * 60_000;

/** Pane width, and the row gaps on desktop and on phones, for detail that lines up with titles. */
const PANE_REM = 0.667;
const GAP_REM = { desk: 0.625, phone: 0.75 };
const TIME_REM = 2.75;
/** About six lines of an open Done row's detail in the rail, where there is no layout to measure. */
const DONE_DETAIL_CHARS = 200;

export type TodayFilter = 'done' | 'merged' | null;

/**
 * Today's parts for the desktop board, which lays them out among Now's sections: the day paragraph
 * under the heading, Working and Chats today in the work column, Done today in the rail.
 */
export interface TodayParts {
  paragraph: ReactNode;
  /** The summary answered with no paragraph and none is being written: nothing will fill its slot. */
  noParagraph: boolean;
  /** No paragraph yet and one is coming: `paragraph` is its shimmer. */
  paragraphLoading: boolean;
  /** Set when the Day Brief request failed; rendered in the board's quiet SourceLine. */
  daySummaryError?: string;
  working: ReactNode;
  earlier: ReactNode;
  done: ReactNode;
  doneCount?: number;
  earlierCount?: number;
  /** What Done today lists, so Since you looked does not list it again. */
  doneTaskIds: ReadonlySet<string>;
  doneCronIds: ReadonlySet<string>;
}

export interface TodayViewProps {
  active: boolean;
  /** The board's header row already shows the date and Refresh; Today then skips its own. */
  hideHeading?: boolean;
  compact: boolean;
  now: number;
  tasks: KanbanTask[];
  crons: CronJob[];
  sources: { tasks: SourceStatus; crons: SourceStatus; sessions: SourceStatus };
  sessions: Session[];
  agentStatus: Record<string, GranularAgentState>;
  busyState: Record<string, boolean>;
  /** The board both tabs read: each chat's turn, the failing lane. */
  board: Board;
  /** The counts Now's heading shows, so the facts say the same. */
  counts: { failing: number; waiting: number };
  /** Thread summaries for every chat today, from the board's one request. */
  summaries: Record<string, ThreadSummary>;
  /** The sessions that request asked for: only these may shimmer while their summary is written. */
  askedSummaries?: ReadonlySet<string>;
  /** Cron run history since midnight (or earlier), from the board's one read. */
  cronRuns: { runs: Record<string, CronRunEntry[]>; status: SourceStatus; partialJobs?: ReadonlySet<string>; missingJobs?: boolean };
  /** Shows Now, where what waits on the operator is. */
  onShowNow?: () => void;
  agentNames: ReadonlyMap<string, string>;
  replies: ReplyConfig;
  /** Now's item actions; without them Run now refreshes the view when it lands. */
  actions?: AttentionActionsConfig;
  /** Set while the gateway is lost; the view's notice already says so. */
  disconnectedSince: number | null;
  onOpen: (target: OpenTarget) => void;
  onRefresh: () => void;
  /** Changes on every Refresh. */
  refreshSignal: number;
  /**
   * Off when the board says unreadable sources in its one line under the heading: the sections
   * then only say what is loading.
   */
  sourceNotes?: boolean;
  /** Opens a section from outside (a jump, a facade cell); a new `n` opens it again. */
  openSignal?: { section: TodaySection; n: number };
  /** The desktop board lays the parts out itself. */
  render?: (parts: TodayParts) => ReactNode;
  /** Asks for the day's paragraph; off where nothing shows it (the phone board). */
  summarize?: boolean;
  /** Active structured `ask_user` prompts waiting on the operator, included in Day Brief facts. */
  actionableQuestions?: readonly QuestionPrompt[];
  /** False while board-level sources (proposals, approvals, asks, later) are still loading. */
  sourcesReady?: boolean;
  /** True while the browser is offline. */
  offline?: boolean;
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}


function ago(ts: number, now: number): string {
  const age = timeAgo(ts, now);
  return age === 'now' ? 'just now' : `${age} ago`;
}

function duration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
}

/** Sources that keep the day from reading complete, in words. Empty on a normal day. */
function gapSentences(sources: Record<DaySource, SourceStatus>, hidden: (source: DaySource) => boolean): string[] {
  const all = Object.keys(SOURCE_NAMES) as DaySource[];
  const errors = all.filter((source) => sources[source].state === 'error' && !hidden(source));
  const out: string[] = [];
  if (errors.length > 0) {
    out.push(`${joinWords(errors.map((source) => SOURCE_NAMES[source]))} could not be read, so this day may be incomplete.`);
  }
  if (sources.tasks.state === 'off') out.push('Tasks are turned off, so done tasks and merged pull requests are not counted.');
  return out;
}

export const TodayView = memo(function TodayView({
  active,
  hideHeading = false,
  compact,
  now,
  tasks,
  crons,
  sources,
  sessions,
  agentStatus,
  busyState,
  board,
  counts,
  summaries: boardSummaries,
  askedSummaries,
  cronRuns,
  onShowNow,
  agentNames,
  replies,
  actions,
  disconnectedSince,
  onOpen,
  onRefresh,
  refreshSignal,
  sourceNotes = true,
  openSignal,
  render,
  summarize: summarizeWanted = true,
  actionableQuestions = [],
  sourcesReady = true,
  offline = false,
}: TodayViewProps) {
  // The day brief is written by an agent turn (`agent`); a gateway that does not offer it has none.
  const agentAbsent = useGatewayLacks('agent');
  const summarize = summarizeWanted && !agentAbsent;
  const daySources = useMemo<Record<DaySource, SourceStatus>>(() => ({
    tasks: sources.tasks,
    crons: sources.crons,
    cronRuns: cronRuns.status,
    sessions: sources.sessions,
  }), [sources.tasks, sources.crons, sources.sessions, cronRuns.status]);

  const day = useMemo(() => buildDay({
    now,
    tasks,
    crons,
    cronRuns: cronRuns.runs,
    partialJobs: cronRuns.partialJobs,
    missingJobs: cronRuns.missingJobs,
    sessions,
    agentStatus,
    busyState,
    chatStates: board.chats,
    failingItems: board.failingNow,
    summaries: boardSummaries,
    agentNames,
    sources: daySources,
  }), [now, tasks, crons, cronRuns.runs, cronRuns.partialJobs, cronRuns.missingJobs, sessions, agentStatus, busyState, board, boardSummaries, agentNames, daySources]);

  // Without the cron list its runs cannot be asked; the Crons note speaks for both. A lost
  // gateway is told by the view's own notice.
  const cronsLive = daySources.crons.state === 'live';
  const isDisconnected = disconnectedSince !== null;
  const gateHidden = useCallback(
    (source: DaySource) => (source === 'cronRuns' && !cronsLive) || (source === 'sessions' && isDisconnected),
    [cronsLive, isDisconnected],
  );
  // The notes say nothing of a source the board's one line already names; an unreadable source
  // still keeps a section from claiming it is empty.
  const hiddenNote = useCallback((source: DaySource) => !sourceNotes || gateHidden(source), [sourceNotes, gateHidden]);

  // Failures marked seen on Now stay in the day, red, so Today never shows less than the board
  // holds; but Now counts only the unseen, so the facts and the Failing count do too, and the
  // seen ones fold under "Seen (n)" as on Now.
  const seenFailingKeys = useMemo(() => new Set(board.brief.seen.blocked.map((item) => item.key)), [board.brief.seen.blocked]);
  const { unseenFailing, seenFailing } = useMemo(() => {
    const isSeen = (row: DayRow) => Boolean(row.item && seenFailingKeys.has(row.item.key));
    return { unseenFailing: day.failing.filter((row) => !isSeen(row)), seenFailing: day.failing.filter(isSeen) };
  }, [day.failing, seenFailingKeys]);

  const allChats = useMemo(() => flattenChats(day.chats), [day.chats]);
  const agentIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const row of [...day.failing, ...day.done, ...day.cronsOk]) if (row.agentId) ids.add(row.agentId);
    for (const row of allChats) if (row.agentId) ids.add(row.agentId);
    return [...ids].sort().join('|');
  }, [day, allChats]);
  const agentIds = useMemo(() => (agentIdsKey ? agentIdsKey.split('|') : []), [agentIdsKey]);
  const { hueFor } = useAgentHues(agentIds);

  // The paragraph is asked only once every source (including proposals, approvals, asks and later)
  // has answered, so a half-read day is never summarized as the whole day.
  const allAnswered = sourcesReady && (Object.keys(daySources) as DaySource[]).every((source) => daySources[source].state !== 'loading');
  const missing = (Object.keys(daySources) as DaySource[])
    .filter((source) => daySources[source].state === 'error')
    .map((source) => SOURCE_NAMES[source].toLowerCase());
  // A chat whose failure is marked seen stays red in the list but is not failing in the facts.
  const summarizeActive = active && summarize;
  const factChats = useMemo(() => {
    if (!summarizeActive) return day.chats;
    const unseenSessions = new Set(board.failingNow.filter((item) => !seenFailingKeys.has(item.key)).map((item) => item.detail.sessionKey));
    const settle = (rows: ChatRow[]): ChatRow[] => rows.map((row) => ({
      ...row,
      failing: row.failing && unseenSessions.has(row.key),
      children: settle(row.children),
      finished: settle(row.finished),
    }));
    return settle(day.chats);
  }, [summarizeActive, day.chats, board.failingNow, seenFailingKeys]);
  // Include active ask_user prompts and exclude suppressed stale chat asks on those same sessions.
  const promptSessionKeys = useMemo(
    () => (summarizeActive ? new Set(actionableQuestions.flatMap((prompt) => (prompt.sessionKey ? [prompt.sessionKey] : []))) : new Set<string>()),
    [summarizeActive, actionableQuestions],
  );
  const waitingForFacts = useMemo<AttentionItem[]>(() => {
    if (!summarizeActive) return [];
    const questionItems: AttentionItem[] = actionableQuestions.map((prompt) => {
      const ownerId =
        prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
      const who = (ownerId ? agentNames.get(ownerId) ?? ownerId : undefined) ?? 'An agent';
      const ask = prompt.questions.map((q) => q.question.trim()).filter(Boolean).join(' / ') || 'Agent question';
      return {
        key: `question:${prompt.id}`,
        source: 'asks',
        sourceId: prompt.id,
        kind: 'ask',
        section: 'decide',
        title: who,
        ownerId,
        updatedAt: prompt.createdAtMs,
        deadline: prompt.expiresAtMs,
        priority: 'high',
        freshness: 'live',
        open: prompt.sessionKey ? { type: 'session', key: prompt.requesterSessionKey ?? prompt.sessionKey } : null,
        detail: { ask, sessionKey: prompt.sessionKey },
      };
    });
    const boardWaiting = board.lanes.waiting.filter(
      (item) => !(item.kind === 'ask' && promptSessionKeys.has(item.detail.sessionKey ?? '')),
    );
    return [...questionItems, ...boardWaiting];
  }, [summarizeActive, actionableQuestions, agentNames, board.lanes.waiting, promptSessionKeys]);
  const missingKey = missing.join('|');
  const facts = useMemo(
    () => (summarizeActive && allAnswered ? dayFacts({ ...day, failing: unseenFailing, chats: factChats }, missing, waitingForFacts, agentNames) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summarizeActive, allAnswered, day, unseenFailing, factChats, missingKey, waitingForFacts, agentNames],
  );
  const summary = useDaySummary({
    active: active && summarize,
    facts,
    signal: `${refreshSignal}|${Math.floor(now / SUMMARY_REASK_MS)}`,
  });

  // Rows open in place; while any is open the order holds still.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const liveDoneEpoch = useMemo(() => `live:${day.done.map((row) => row.key).join('|')}`, [day.done]);
  const liveChatsEpoch = useMemo(() => `live:${day.chats.map((row) => row.key).join('|')}`, [day.chats]);
  const [frozen, setFrozen] = useState<{ done: string; chats: string } | null>(null);
  const presentKeys = useMemo(() => new Set([
    ...[...day.failing, ...day.done, ...day.cronsOk].map((row) => `done:${row.key}`),
    ...allChats.map((row) => `chat:${row.key}`),
  ]), [day, allChats]);
  // Only rows still in the day hold the order.
  const openCount = [...expanded].filter((key) => presentKeys.has(key)).length;
  const holding = openCount > 0 && frozen !== null;
  const done = useStableOrder(day.done, holding ? frozen.done : liveDoneEpoch);
  const chats = useStableOrder(day.chats, holding ? frozen.chats : liveChatsEpoch);

  const expandedRef = useRef(expanded);
  const openCountRef = useRef(openCount);
  const liveEpochsRef = useRef({ done: liveDoneEpoch, chats: liveChatsEpoch });
  useLayoutEffect(() => {
    expandedRef.current = expanded;
    openCountRef.current = openCount;
    liveEpochsRef.current = { done: liveDoneEpoch, chats: liveChatsEpoch };
  });
  const setRowOpen = useCallback((key: string, open: boolean) => {
    if (open === expandedRef.current.has(key)) return;
    if (open && openCountRef.current === 0) setFrozen(liveEpochsRef.current);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const toggle = useCallback((key: string) => setRowOpen(key, !expandedRef.current.has(key)), [setRowOpen]);

  const sections = useTodaySections(compact);
  const openSection = sections.set;
  const signalN = openSignal?.n;
  const signalSection = openSignal?.section;
  useEffect(() => {
    if (signalN !== undefined && signalSection) openSection(signalSection, true);
    // Only a new signal opens it; the operator may close it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signalN]);
  const [okOpen, setOkOpen] = useState(false);
  const [filter, setFilter] = useState<TodayFilter>(null);

  // Which row a reply was sent from, per target session, so only that row shows it.
  const [sentFrom, setSentFrom] = useState<Record<string, string>>({});
  const markSent = useCallback((sessionKey: string, rowKey: string) => setSentFrom((prev) => ({ ...prev, [sessionKey]: rowKey })), []);

  // Chats' summaries come with the board; an open task row's thread that is not a chat today
  // is asked on its own.
  const summaryKeys = useMemo(() => {
    const keys: string[] = [];
    for (const row of [...day.done, ...day.failing]) {
      if (expanded.has(`done:${row.key}`) && row.sessionKey && !boardSummaries[row.sessionKey]) keys.push(row.sessionKey);
    }
    return [...new Set(keys)].slice(0, MAX_SUMMARY_KEYS);
  }, [day.done, day.failing, expanded, boardSummaries]);
  const repliesEnded = useSyncExternalStore(
    replies.store.subscribe,
    () => summaryKeys.map((key) => replies.store.get(key)?.endedAt ?? '').join('|'),
  );
  const openRowSummaries = useAttentionSummaries({
    active,
    sessionKeys: summaryKeys,
    signal: `${refreshSignal}|${repliesEnded}`,
  });
  const threadSummaries = useMemo(() => ({ ...openRowSummaries, ...boardSummaries }), [openRowSummaries, boardSummaries]);
  // A summary that was asked for (by the board, or here for an open row) and has no text yet.
  const awaitingSummary = useCallback((key: string | undefined) => (
    !offline && key ? summaryAwaited(threadSummaries[key], Boolean(askedSummaries?.has(key)) || summaryKeys.includes(key)) : false
  ), [offline, threadSummaries, askedSummaries, summaryKeys]);

  // Run now and Pause go through Now's actions; alone, Today refreshes once one lands.
  const kanbanEnabled = sources.tasks.state !== 'off';
  const fallbackActions = useMemo<AttentionActionsConfig>(() => ({ kanbanEnabled, onDone: () => onRefresh() }), [kanbanEnabled, onRefresh]);
  const itemActions = actions ?? fallbackActions;

  // "today" from 04:00; before it the working day is still yesterday's, named by its weekday.
  const word = useMemo(() => dayWord(now), [now]);
  const yet = word.lower === 'today' ? 'yet today' : `on ${word.title}`;
  const rowProps = useMemo<RowCommon>(
    () => ({ compact, now, dayLower: word.lower, replies, onOpen, hueFor, nameOf: replies.nameOf, onSent: markSent, sentFrom, actions: itemActions, awaitingSummary }),
    [compact, now, word.lower, replies, onOpen, hueFor, markSent, sentFrom, itemActions, awaitingSummary],
  );

  // Filters narrow Done to what a fact counts; Chats and Failing are never narrowed.
  const shownDone = useMemo(
    () => done.items.filter((row) => filter === null || (row.kind === 'task' && (filter === 'done' || (row.prs?.length ?? 0) > 0))),
    [done.items, filter],
  );
  const showOk = filter === null && day.cronsOk.length > 0;

  const jump = (section: TodaySection) => {
    sections.set(section, true);
    // After the section renders open.
    requestAnimationFrame(() => document.getElementById(`today-${section}`)?.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() }));
  };
  const applyFilter = (next: Exclude<TodayFilter, null>) => {
    const value = filter === next ? null : next;
    setFilter(value);
    if (value) jump('done');
  };

  // The counts are the board's, as Now's heading shows them.
  const { stats } = day;


  const toggleSection = sections.toggle;
  const clearFilter = useMemo(
    () =>
      filter ? (
        <button type="button" onClick={() => setFilter(null)} className={cn(variantClass('text', compact), 'text-[0.8rem]')}>
          Show all
        </button>
      ) : null,
    [filter, compact],
  );

  // The desktop board: Failing and Waiting on you hold what fails or waits, so the chats split into
  // Working and Chats today without them.
  const deskChats = useMemo(() => (render ? splitDeskChats(chats.items) : { working: [], earlier: [] }), [render, chats.items]);
  const earlierCount = useMemo(() => (render ? flattenChats(deskChats.earlier).length : 0), [render, deskChats.earlier]);
  const earlierSection = useMemo(
    () =>
      render && earlierCount > 0 ? (
        <DaySection
          id="today-earlier"
          title={`Chats ${word.lower}`}
          count={earlierCount}
          open={sections.open.earlier}
          onToggle={() => toggleSection('earlier')}
          compact={compact}
        >
          {sections.open.earlier ? (
            <div className="flex flex-col gap-0.5">
              {deskChats.earlier.map((row) => (
                <ChatRowView
                  key={row.key}
                  row={row}
                  depth={0}
                  newKeys={chats.newKeys}
                  expanded={expanded}
                  onToggle={toggle}
                  setOpen={setRowOpen}
                  summaries={threadSummaries}
                  {...rowProps}
                />
              ))}
            </div>
          ) : null}
        </DaySection>
      ) : false,
    [render, earlierCount, word.lower, sections.open.earlier, toggleSection, compact, deskChats.earlier, chats.newKeys, expanded, toggle, setRowOpen, threadSummaries, rowProps],
  );

  const doneCount = day.done.length;
  const nothingDone = doneCount === 0 && day.cronsOk.length === 0;
  // With only the cron line under it, a 0 beside the receipt counts reads as a bug: no count then.
  const shownDoneCount = doneCount === 0 && day.cronsOk.length > 0 ? undefined : doneCount;
  const doneSection = useMemo(
    () => (
      <DaySection
        id="today-done"
        title={`Done ${word.lower}`}
        count={shownDoneCount}
        open={sections.open.done}
        onToggle={() => toggleSection('done')}
        compact={compact}
        trailing={filter ? clearFilter : null}
      >
        {sections.open.done ? (
          <>
        <TodayNotes sources={daySources} relevant={SECTION_SOURCES.done} hidden={hiddenNote} offline={offline} compact={compact} onOpen={onOpen} />
        {filter === null && daySources.crons.state === 'live' && (
          <p className={cn('m-0 text-[0.8rem] text-muted-foreground', compact && 'px-4')}>
            {stats.cronPartial && 'Partial cron history. '}
            Since local midnight · listed jobs only. Removed jobs are not included.
          </p>
        )}
        {nothingDone ? (
          <Empty compact={compact} hidden={hasNotes(daySources, 'done', gateHidden)}>{`Nothing has finished ${yet}.`}</Empty>
        ) : (
          <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
            {shownDone.map((row, index) => (
              <DoneRowView
                key={row.key}
                row={row}
                showTime={index === 0 || formatClock(shownDone[index - 1].at) !== formatClock(row.at)}
                isNew={done.newKeys.has(row.key)}
                open={expanded.has(`done:${row.key}`)}
                onToggle={() => toggle(`done:${row.key}`)}
                summary={row.sessionKey ? threadSummaries[row.sessionKey] : undefined}
                {...rowProps}
              />
            ))}
            {showOk && (
              <CronsOk
                rows={day.cronsOk}
                counts={stats.receipts}
                partial={stats.cronPartial}
                alone={shownDone.length === 0}
                open={okOpen}
                onToggle={() => setOkOpen((prev) => !prev)}
                expanded={expanded}
                onToggleRow={toggle}
                common={rowProps}
              />
            )}
            {filter !== null && shownDone.length === 0 && (
              <Empty compact={compact} hidden={false}>
                {filter === 'merged' ? `Nothing merged ${yet}.` : `No task done ${yet}.`}
              </Empty>
            )}
          </div>
        )}
          </>
        ) : null}
      </DaySection>
    ),
    [compact, word.lower, shownDoneCount, sections.open.done, toggleSection, filter, clearFilter, daySources, hiddenNote, offline, onOpen, nothingDone, gateHidden, yet, shownDone, done.newKeys, expanded, toggle, threadSummaries, rowProps, showOk, day.cronsOk, stats.receipts, stats.cronPartial, okOpen],
  );

  // While a new paragraph is written the last one stands in, muted and dated, so it reads as the
  // previous reading rather than the day as it is now; it switches back in 120ms when ready. The
  // time sits beside its last line, never inside the text, so it adds no line and nothing below
  // moves when it comes and goes.
  const asOf = (summary?.status === 'pending' || summary?.stale) && summary.text ? summary.updatedAt ?? null : undefined;
  // No text yet, and one is coming: the day is still being read or its paragraph written.
  const paragraphLoading = !offline && summarize && !summary?.text && (summary === undefined || summary.status === 'pending');
  const paragraph = useMemo(
    () =>
      !summarize
        ? null
        : summary?.text ? (
            <div className="flex flex-wrap items-baseline-last gap-x-4">
              <p
                data-testid="today-paragraph"
                data-stale={asOf !== undefined || undefined}
                className={cn(
                  'm-0 max-w-[72ch] animate-fade-in text-[1rem] leading-relaxed [text-wrap:pretty] transition-colors duration-[var(--switch-duration)] ease-[var(--switch-ease)]',
                  asOf !== undefined ? 'text-muted-foreground' : 'text-foreground',
                )}
              >
                {summary.text}
              </p>
              {typeof asOf === 'number' && (
                <span data-testid="today-paragraph-as-of" className="whitespace-nowrap font-mono text-[0.8rem] tabular text-muted-foreground">{`as of ${formatClock(asOf)}`}</span>
              )}
            </div>
          ) : paragraphLoading ? (
            // Until the first paragraph lands its lines shimmer at the reading measure, so it lands in place.
            <div data-testid="today-paragraph-shimmer" className="w-full max-w-[72ch] text-[1rem] leading-relaxed">
              <span className="sr-only" role="status">Summarizing the day...</span>
              <SummaryShimmer widths={compact ? ['100%', '96%', '100%', '54%'] : ['100%', '97%', '61%']} />
            </div>
          ) : null,
    [summarize, summary?.text, asOf, paragraphLoading, compact],
  );

  const doneTaskIds = useMemo(
    () => (render ? new Set(day.done.flatMap((row) => (row.taskId ? [row.taskId] : []))) : new Set<string>()),
    [render, day.done],
  );
  const doneCronIds = useMemo(
    () => (render ? new Set([...day.done, ...day.cronsOk].flatMap((row) => (row.cronId ? [row.cronId] : []))) : new Set<string>()),
    [render, day.done, day.cronsOk],
  );

  if (render) {
    // A gateway without `agent` writes no day brief: no slot for it, and no control to show it
    const noParagraph = Boolean(
      agentAbsent ||
      (offline && !summary?.text) ||
      (summary && !summary.text && summary.status !== 'pending'),
    );
    const daySummaryError =
      summary?.status === 'error' && (disconnectedSince === null || Boolean(summary.error))
        ? (summary.error ?? '')
        : undefined;
    return (
      <>
        {render({
          paragraph,
          noParagraph,
          paragraphLoading,
          daySummaryError,
          working: null,
          earlier: earlierSection,
          done: doneSection,
          doneCount,
          earlierCount,
          doneTaskIds,
          doneCronIds,
        })}
      </>
    );
  }

  type FactId = 'chats' | 'runs' | 'waiting' | 'failing' | Exclude<TodayFilter, null>;
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
  const factItems: Array<{ id: FactId; n: number; word: string; tone?: 'error' | 'operator' }> = [
    ...(counts.failing > 0 ? [{ id: 'failing' as const, n: counts.failing, word: 'failing', tone: 'error' as const }] : []),
    ...(counts.waiting > 0 ? [{ id: 'waiting' as const, n: counts.waiting, word: 'waiting on you', tone: 'operator' as const }] : []),
    { id: 'chats', n: stats.chats, word: plural(stats.chats, 'chat', 'chats') },
    ...(stats.runs > 0 ? [{ id: 'runs' as const, n: stats.runs, word: plural(stats.runs, 'run', 'runs') }] : []),
    { id: 'done', n: stats.done, word: plural(stats.done, 'task done', 'tasks done') },
    ...(stats.merged > 0 ? [{ id: 'merged' as const, n: stats.merged, word: plural(stats.merged, 'PR merged', 'PRs merged') }] : []),
  ];
  const onFact = (id: FactId) => {
    if (id === 'chats' || id === 'runs') jump('chats');
    else if (id === 'failing') jump(id);
    else if (id === 'waiting') onShowNow?.();
    else applyFilter(id);
  };
  const gaps = sourceNotes ? gapSentences(daySources, hiddenNote) : [];
  const chatsSection = (
    <DaySection
      id="today-chats"
      title={`Chats ${word.lower}`}
      count={stats.chats}
      open={sections.open.chats}
      onToggle={() => toggleSection('chats')}
      compact={compact}
    >
      <TodayNotes sources={daySources} relevant={SECTION_SOURCES.chats} hidden={hiddenNote} offline={offline} compact={compact} onOpen={onOpen} />
      {chats.items.length > 0 ? (
        <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
          {chats.items.map((row) => (
            <ChatRowView
              key={row.key}
              row={row}
              depth={0}
              newKeys={chats.newKeys}
              expanded={expanded}
              onToggle={toggle}
              setOpen={setRowOpen}
              summaries={threadSummaries}
              {...rowProps}
            />
          ))}
        </div>
      ) : (
        <Empty compact={compact} hidden={hasNotes(daySources, 'chats', gateHidden)}>{`No chats ${yet}.`}</Empty>
      )}
    </DaySection>
  );

  // What is failing now, by the board: never under Done. Seen ones fold, as on Now.
  const failingRow = (row: DayRow) => (
    <FailingRow
      key={row.key}
      row={row}
      item={row.item!}
      open={expanded.has(`done:${row.key}`)}
      onToggle={() => toggle(`done:${row.key}`)}
      {...rowProps}
    />
  );
  const failingSection = day.failing.length > 0 && (
    <DaySection
      id="today-failing"
      title="Failing"
      count={unseenFailing.length}
      open={sections.open.failing}
      onToggle={() => toggleSection('failing')}
      compact={compact}
    >
      {unseenFailing.length > 0 && (
        <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
          {unseenFailing.map(failingRow)}
        </div>
      )}
      <SeenFold count={seenFailing.length} compact={compact}>
        <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
          {seenFailing.map(failingRow)}
        </div>
      </SeenFold>
    </DaySection>
  );

  return (
    <div className={cn('flex w-full flex-col', compact ? 'gap-4 pb-8' : 'gap-6 pb-6')}>
      <section aria-label="Today summary" className={cn('flex flex-col gap-1.5', compact && 'px-4')}>
        {!hideHeading && (
          <div className="flex items-start gap-3">
            <h1 className="m-0 text-[1.2rem] font-semibold leading-tight text-foreground">
              {dayHeading(now)}
            </h1>
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => { if (!offline) onRefresh(); }}
              disabled={offline}
              className={cn('shell-chip shrink-0', compact && 'min-h-[2.933rem]!', offline && 'cursor-not-allowed opacity-60')}
            >
              Refresh
            </button>
          </div>
        )}
        <p data-testid="today-facts" className="m-0 text-[0.867rem] text-muted-foreground">
          <DotRow
            items={factItems.map((fact) => ({
              key: fact.id,
              node: (
                <button
                  type="button"
                  data-testid={`today-fact-${fact.id}`}
                  aria-pressed={fact.id === 'done' || fact.id === 'merged' ? filter === fact.id : undefined}
                  onClick={() => onFact(fact.id)}
                  className={cn(
                    TEXT_BUTTON,
                    'decoration-transparent hover:decoration-current',
                    compact && 'inline-block min-h-[2.933rem] min-w-[2.933rem] leading-[2.933rem]',
                    filter === fact.id && 'text-foreground decoration-foreground',
                  )}
                >
                  <span className={cn('font-mono tabular', fact.tone === 'error' ? 'text-destructive' : fact.tone === 'operator' ? 'text-operator-text' : 'text-foreground')}>{fact.n}</span>
                  {` ${fact.word}`}
                </button>
              ),
            }))}
          />
        </p>
        {paragraph}
        {gaps.length > 0 && (
          <p className="m-0 max-w-[90ch] text-[0.8rem] leading-normal text-muted-foreground">{gaps.join(' ')}</p>
        )}
      </section>

      {/* The board's grid: Chats in the wide column, Done in the rail; one column on phones. */}
      <div className={cn('attention-grid items-start', compact && 'gap-y-2!')}>
        <div className="flex min-w-0 flex-col">{chatsSection}</div>
        <div className={cn('flex min-w-0 flex-col', compact ? 'gap-2' : 'gap-6')}>
          {failingSection}
          {doneSection}
        </div>
      </div>
    </div>
  );
});

function hasNotes(sources: Record<DaySource, SourceStatus>, section: TodaySection, hidden: (source: DaySource) => boolean): boolean {
  return SECTION_SOURCES[section].some((source) => {
    const state = sources[source].state;
    return state === 'loading' || (state === 'error' && !hidden(source)) || (section === 'done' && source === 'tasks' && state === 'off');
  });
}

function DaySection({
  id,
  title,
  count,
  open,
  onToggle,
  compact,
  trailing,
  children,
}: {
  id: string;
  title: string;
  /** Left out when a number would mislead; the heading then stands alone. */
  count?: number;
  open: boolean;
  onToggle: () => void;
  compact: boolean;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex min-w-0 scroll-mt-4 flex-col gap-3">
      <div className="flex items-center gap-3 border-b border-border">
        {/* On phones the head reads as the board's other section heads: a quiet label, its count. */}
        <h2 className={cn('m-0 min-w-0 flex-1 text-[0.867rem] font-semibold', compact ? 'text-muted-foreground' : 'text-foreground')}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            onClick={onToggle}
            className={cn(
              'flex w-full cursor-pointer items-center text-left hover:bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
              compact ? 'min-h-[2.933rem] gap-x-1.5 px-4' : 'min-h-7 gap-x-2',
            )}
          >
            {!compact && (
              <ChevronRight
                size={14}
                aria-hidden="true"
                className={cn('shrink-0 text-muted-foreground transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')}
              />
            )}
            <span id={`${id}-title`}>{title}</span>
            {count !== undefined && (
              <span
                data-testid={`${id}-count`}
                className={cn('font-mono tabular', compact ? 'font-medium text-foreground' : 'text-[0.8rem] font-normal text-muted-foreground')}
              >
                {count}
              </span>
            )}
            {compact && (
              <ChevronRight
                size={14}
                aria-hidden="true"
                className={cn('ml-auto shrink-0 text-muted-foreground transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')}
              />
            )}
          </button>
        </h2>
        {trailing && <span className={cn('shrink-0', compact && 'pr-4')}>{trailing}</span>}
      </div>
      {open && <div id={`${id}-body`} className="flex min-w-0 flex-col gap-3">{children}</div>}
    </section>
  );
}

/** Failures marked seen: a collapsed count, as on Now; they are not gone. */
function SeenFold({ count, compact, children }: { count: number; compact: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  if (count === 0) return null;
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'flex cursor-pointer items-center self-start text-[0.8rem] text-muted-foreground hover:text-foreground',
          compact ? 'min-h-[max(2.933rem,44px)] px-4' : 'min-h-[var(--row-unit)]',
        )}
      >
        {`Seen (${count})`}
      </button>
      {open && children}
    </div>
  );
}

function Empty({ compact, hidden, children }: { compact: boolean; hidden: boolean; children: React.ReactNode }) {
  if (hidden) return null;
  return <p className={cn('m-0 text-[0.867rem] text-muted-foreground', compact && 'px-4')}>{children}</p>;
}

function TodayNotes({
  sources,
  relevant,
  hidden,
  offline = false,
  compact,
  onOpen,
}: {
  sources: Record<DaySource, SourceStatus>;
  relevant: DaySource[];
  hidden: (source: DaySource) => boolean;
  offline?: boolean;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
}) {
  const errors = offline ? [] : relevant.filter((source) => sources[source].state === 'error' && !hidden(source));
  const loading = offline ? [] : relevant.filter((source) => sources[source].state === 'loading');
  const offlineUnavailable = offline && relevant.some((source) => sources[source].state === 'loading');
  const off = relevant.includes('tasks') && sources.tasks.state === 'off' && !hidden('tasks');
  if (errors.length === 0 && loading.length === 0 && !offlineUnavailable && !off) return null;
  return (
    <div className={cn('flex flex-col gap-1 text-[0.867rem] text-muted-foreground', compact && 'px-4')}>
      {errors.map((source) => {
        const error = sources[source].error?.trim();
        const panel = source === 'tasks' ? 'tasks' : source === 'sessions' ? null : 'crons';
        return (
          <p key={source} className="m-0 flex flex-wrap items-center gap-x-2">
            <span className="text-foreground">
              {error ? `${SOURCE_NAMES[source]} could not be read (${error}).` : `${SOURCE_NAMES[source]} could not be read.`}
            </span>
            {panel && (
              <button
                type="button"
                onClick={() => onOpen({ type: 'source', source: panel })}
                className={variantClass('text', compact)}
              >
                {panel === 'crons' ? 'Open Crons' : 'Open Tasks'}
              </button>
            )}
          </p>
        );
      })}
      {loading.length > 0 && (
        <p className="m-0">{`Loading ${joinWords(loading.map((source) => SOURCE_NAMES[source].toLowerCase()))}.`}</p>
      )}
      {offlineUnavailable && (
        <p className="m-0">Offline. Data is not available yet.</p>
      )}
      {off && <p className="m-0">Tasks are turned off.</p>}
    </div>
  );
}

// ── Rows ─────────────────────────────────────────────────────────────

interface RowCommon {
  compact: boolean;
  now: number;
  /** "today", or the working day's weekday before 04:00. */
  dayLower: string;
  replies: ReplyConfig;
  onOpen: (target: OpenTarget) => void;
  hueFor: (agentId: string) => string;
  nameOf?: (sessionKey: string) => string | undefined;
  onSent: (sessionKey: string, rowKey: string) => void;
  sentFrom: Record<string, string>;
  actions: AttentionActionsConfig;
  /** The session's summary was asked for and has no text yet: its lines shimmer. */
  awaitingSummary: (sessionKey: string | undefined) => boolean;
}

const ROW_BUTTON = 'flex min-w-0 flex-1 cursor-pointer items-start text-left transition-colors duration-[120ms] ease-[var(--switch-ease)] hover:bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

/** Left padding of a row's toggle, in rem: phones pad 16px, the desktop 4px; nesting adds an indent. */
function rowInset(compact: boolean, depth = 0): number {
  return (compact ? 1 : 0.25) + depth * (compact ? 1.25 : 1.5);
}

/** Where the title starts, so an open row's detail lines up with it. */
function titleInset(compact: boolean, { time, depth = 0 }: { time: boolean; depth?: number }): number {
  const gap = compact ? GAP_REM.phone : GAP_REM.desk;
  return rowInset(compact, depth) + (time ? TIME_REM + gap : 0) + PANE_REM + gap;
}

function rowButtonClass(compact: boolean) {
  return cn(ROW_BUTTON, compact ? 'min-h-[60px] gap-3 py-1.5 pr-4 leading-snug' : 'min-h-[2.933rem] gap-2.5 rounded-[3px] py-[0.333rem] pr-1 leading-[1.35]');
}

function Chevron({ open, compact }: { open: boolean; compact: boolean }) {
  // The whole row opens on a phone, so the chevron gives its width back to the text.
  if (compact) return null;
  return (
    <ChevronRight
      size={16}
      aria-hidden="true"
      className={cn('mt-0.5 shrink-0 text-muted-foreground transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')}
    />
  );
}

/** The time column: printed once when rows in a row share a minute. */
function TimeCell({ at, show }: { at: number; show: boolean }) {
  return (
    <span className="w-[2.75rem] shrink-0 pt-px font-mono text-[0.8rem] tabular text-muted-foreground" aria-hidden={!show}>
      {show ? formatClock(at) : ''}
    </span>
  );
}

function PaneSlot({ children }: { children: React.ReactNode }) {
  // Lines the pane up with the first line of text.
  return <span className="flex h-[1.15rem] shrink-0 items-center">{children}</span>;
}

/** The way to message from a row: Reply when it waits on the operator, Ask <parent> for an ended session, else Nudge. */
function composerWords(target: ReplyTarget, waiting: boolean, name: string | undefined) {
  if (target.ask) return { label: name ? `Ask ${name}` : 'Ask the parent', verb: 'Ask' };
  return waiting ? { label: 'Reply', verb: 'Reply to' } : { label: 'Nudge', verb: 'Nudge' };
}

/**
 * A row's message control. Closed, it is the Reply outline button on a row that waits on the
 * operator (the same main action as Now) and muted text (Nudge, Ask) otherwise; open, the field.
 */
function Composer({
  rowKey,
  target,
  waiting,
  composing,
  setComposing,
  common,
}: {
  rowKey: string;
  target: ReplyTarget;
  waiting: boolean;
  composing: boolean;
  setComposing: (value: boolean) => void;
  common: RowCommon;
}) {
  const { replies, compact, nameOf, onSent } = common;
  const name = nameOf?.(target.sessionKey);
  const words = composerWords(target, waiting, name);
  if (composing) {
    return (
      <ReplyField
        config={replies}
        sessionKey={target.sessionKey}
        name={name}
        compact={compact}
        context={target.context}
        verb={words.verb}
        onSent={() => onSent(target.sessionKey, rowKey)}
        onClose={() => setComposing(false)}
      />
    );
  }
  if (waiting && !target.ask) {
    return (
      <button type="button" onClick={() => setComposing(true)} className={variantClass('outline', compact)}>
        Reply
      </button>
    );
  }
  return (
    <ReplyButton
      config={replies}
      sessionKey={target.sessionKey}
      compact={compact}
      label={words.label}
      onClick={() => setComposing(true)}
    />
  );
}

/** The reply sent from this row, while it is the latest one for the target session. */
function RowReply({ rowKey, target, common, hue, inset }: { rowKey: string; target?: ReplyTarget; common: RowCommon; hue?: string; inset: number }) {
  const { replies, compact, onOpen, nameOf, sentFrom } = common;
  const reply = useInlineReply(replies.store, target?.sessionKey, 'item');
  if (!target || !reply || sentFrom[target.sessionKey] !== rowKey) return null;
  return (
    <div className={cn('pb-2', compact ? 'pr-4' : 'pr-1')} style={{ paddingLeft: `${inset}rem` }}>
      <ReplyPanel
        reply={reply}
        name={nameOf?.(target.sessionKey)}
        hue={hue}
        compact={compact}
        onOpen={onOpen}
        onDismiss={() => replies.store.dismiss(reply.sessionKey)}
      />
    </div>
  );
}

function OwnerName({ name, hue }: { name: string; hue?: string }) {
  return (
    <span className={cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>{name}</span>
  );
}

function Detail({ inset, compact, children }: { inset: number; compact: boolean; children: React.ReactNode }) {
  return (
    <div
      data-testid="today-row-detail"
      className={cn('flex min-w-0 flex-col gap-2 pb-3 [overflow-wrap:anywhere]', compact ? 'pr-4' : 'pr-1')}
      style={{ paddingLeft: `${inset}rem` }}
    >
      {children}
    </div>
  );
}

/** A cron run's facts for an open cron row: what happened in it, its last output, and the next run. */
function CronFacts({ row, now, nameOf }: { row: DayRow; now: number; nameOf?: (sessionKey: string) => string | undefined }) {
  const cron = row.cron;
  if (!cron) return null;
  const latest = cron.latest;
  const output = latest?.summary;
  const agentId = row.agentId ?? agentOfJob(cron.job);
  const who = (agentId && nameOf?.(`agent:${agentId}:main`)) || agentId || 'The agent';
  const failureRow = row.failed || row.key.endsWith(':failed');
  const line = [
    latest ? `${failureRow ? 'Failed run' : latest.manual ? 'Manual record' : 'Last run'} ${formatDayClock(latest.at, now)}` : undefined,
    latest?.durationMs !== undefined ? `took ${duration(latest.durationMs)}` : undefined,
    cron.nextRun !== undefined ? `next ${formatDayClock(cron.nextRun, now)}` : cron.enabled ? undefined : 'paused',
  ].filter(Boolean).join(' · ');
  return (
    <>
      {latest && <RunSteps run={latest} context={stepContextOf(cron.job, who)} />}
      {cron.error && (
        <p className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8rem] text-destructive">{cron.error}</p>
      )}
      {output && <p data-testid="today-cron-output" className="m-0 max-w-[72ch] whitespace-pre-wrap text-[0.867rem] leading-relaxed text-foreground">{output}</p>}
      {line && <p className="m-0 text-[0.8rem] text-muted-foreground"><Clocked text={line} /></p>}
    </>
  );
}

/**
 * One failing item: the time it failed, a red pane, the title and what failed. Its main action
 * (Run now, Retry) keeps its slot at the right whether the row is open or closed; open, the
 * row shows the error whole and the other actions under it.
 */
function FailingRow({
  row,
  item,
  open,
  onToggle,
  ...common
}: RowCommon & { row: DayRow; item: AttentionItem; open: boolean; onToggle: () => void }) {
  const { compact, now, onOpen, actions, nameOf } = common;
  const state = useItemActions(item, actions);
  const primary = state.actions.primary;
  const failures = row.cron?.failedAt.length ?? 0;
  const sub = [
    `Failed ${formatDayClock(row.at, now)}`,
    failures > 1 ? `${failures} times ${common.dayLower}` : undefined,
  ].filter(Boolean).join(' · ');
  const target = item.open;
  const openSource = target && (
    <button type="button" onClick={() => onOpen(target)} className={variantClass('text', compact)}>{openLabel(item)}</button>
  );
  const error = item.detail.error;

  return (
    <div data-testid="today-failing" className={cn('flex min-w-0 flex-col', compact && 'border-b border-border')}>
      <div className={cn('flex min-w-0 items-center gap-2', compact ? 'pr-4' : 'pr-1')}>
        <button
          type="button"
          data-testid="today-row"
          aria-expanded={open}
          onClick={onToggle}
          className={cn(rowButtonClass(compact), compact && 'pr-0')}
          style={{ paddingLeft: `${rowInset(compact)}rem` }}
        >
          <TimeCell at={row.at} show />
          <PaneSlot><Pane state="error" label="Failed" /></PaneSlot>
          <span className={cn('flex min-w-0 flex-1 flex-col', compact && 'gap-0.5')}>
            <span className={cn('min-w-0 text-foreground', compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]', !open && (compact ? 'line-clamp-2' : 'truncate'))}>{row.title}</span>
            <span className={cn('min-w-0 text-destructive', compact ? 'text-[0.867rem]' : 'text-[0.8rem]', !open && 'truncate')}><Clocked text={sub} /></span>
          </span>
          <Chevron open={open} compact={compact} />
        </button>
        {primary && <ActionButton state={state} action={primary} variant="outline" compact={compact} />}
      </div>
      {open && (
        <Detail inset={titleInset(compact, { time: true })} compact={compact}>
          {row.cron ? <CronFacts row={row} now={now} nameOf={nameOf} /> : error && (
            <p className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8rem] text-destructive">{error}</p>
          )}
          <ActionStrip state={state} compact={compact} omitPrimary extra={openSource} />
        </Detail>
      )}
      {!open && state.error && (
        <div className="pb-2" style={{ paddingLeft: `${titleInset(compact, { time: true })}rem` }}>
          <ActionError message={state.error} />
        </div>
      )}
    </div>
  );
}

/** The line under a finished row's title. */
function doneSub(row: DayRow, now: number): string {
  if (row.kind === 'task') {
    const prs = row.prs ?? [];
    return prs.length > 0 ? `merged ${prs.map((pr) => `#${pr.number}`).join(', ')}` : 'Task done';
  }
  const cron = row.cron;
  if (!cron) return 'Cron ran';
  const failed = cron.failedAt.map((at) => formatClock(at));
  const failedWords = failed.length > 3 ? `${failed.length} times, last ${failed.at(-1)}` : joinWords(failed);
  if (!cron.enabled) return `Failed ${failedWords}, now paused`;
  if (cron.recoveredAt !== undefined) return `Failed ${failedWords}, recovered ${formatDayClock(cron.recoveredAt, now)}`;
  if (cron.checkedAt !== undefined) return `Failed ${failedWords}, check at ${formatDayClock(cron.checkedAt, now)} was fine`;
  return `Failed ${failedWords}`;
}

function DoneRowView({
  row,
  showTime,
  isNew,
  open,
  onToggle,
  summary,
  ...common
}: RowCommon & {
  row: DayRow;
  showTime: boolean;
  isNew: boolean;
  open: boolean;
  onToggle: () => void;
  summary?: ThreadSummary;
}) {
  const { compact, now, onOpen, hueFor, nameOf } = common;
  const [composing, setComposing] = useState(false);
  const hue = row.agentId ? hueFor(row.agentId) : undefined;
  const ownerName = row.kind === 'task' && row.agentId ? nameOf?.(`agent:${row.agentId}:main`) ?? row.agentId : undefined;
  const linkClass = variantClass('text', compact);
  const rowKey = `done:${row.key}`;
  const inset = titleInset(compact, { time: true });

  return (
    <div
      data-agent={row.agentId}
      data-at={row.at}
      // Since you looked jumps here by the item it stands for.
      data-jump={row.taskId ? `tasks:${row.taskId}` : row.cronId ? `crons:${row.cronId}` : undefined}
      className={cn('flex min-w-0 flex-col', compact && 'border-b border-border')}
    >
      <button
        type="button"
        data-testid="today-row"
        aria-expanded={open}
        onClick={onToggle}
        className={rowButtonClass(compact)}
        style={{ paddingLeft: `${rowInset(compact)}rem` }}
      >
        <TimeCell at={row.at} show={showTime} />
        {/* Finished work keeps a dark pane; the agent's hue is on its name. */}
        <PaneSlot><Pane state="off" label="Finished" /></PaneSlot>
        <span className={cn('flex min-w-0 flex-1 flex-col', compact && 'gap-0.5')}>
          <span className="flex min-w-0 items-start gap-2">
            <span className={cn('min-w-0 flex-1 text-foreground', compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]', !open && (compact ? 'line-clamp-2' : 'truncate'))}>{row.title}</span>
            {isNew && <NewTag />}
          </span>
          <span className={cn('min-w-0 text-muted-foreground', compact ? 'text-[0.867rem]' : 'text-[0.8rem]', !open && 'truncate')}>
            {ownerName && <><OwnerName name={ownerName} hue={hue} />{' · '}</>}
            <Clocked text={doneSub(row, now)} />
          </span>
        </span>
        <Chevron open={open} compact={compact} />
      </button>
      {open && (
        <Detail inset={inset} compact={compact}>
          {row.kind === 'cron' && <CronFacts row={row} now={now} nameOf={nameOf} />}
          {/* Six lines in the rail at most; the rest opens in place. */}
          {row.detail && (
            <ClampedText text={row.detail} chars={DONE_DETAIL_CHARS} measure compact={compact} className="max-w-[72ch] text-[0.867rem] leading-relaxed text-foreground" />
          )}
          <WhatHappened summary={summary} awaiting={common.awaitingSummary(row.sessionKey)} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {(row.prs ?? []).filter((pr) => pr.href).map((pr) => (
              <a key={pr.number} href={pr.href} target="_blank" rel="noopener noreferrer" className={cn(linkClass, 'inline-flex items-center')}>
                {`Open PR #${pr.number}`}
              </a>
            ))}
            {row.taskId && (
              <button type="button" onClick={() => onOpen({ type: 'task', id: row.taskId! })} className={linkClass}>Open task</button>
            )}
            {row.cronId && (
              <button type="button" onClick={() => onOpen({ type: 'cron', id: row.cronId! })} className={linkClass}>Open cron</button>
            )}
            {row.sessionKey && (
              <button type="button" onClick={() => onOpen({ type: 'session', key: row.sessionKey! })} className={linkClass}>Open in chat</button>
            )}
            {row.target && !composing && (
              <Composer rowKey={rowKey} target={row.target} waiting={false} composing={false} setComposing={setComposing} common={common} />
            )}
          </div>
          {row.target && composing && (
            // Keyed by who it goes to: when a run ends and the reply moves to its parent, an open
            // draft clears rather than reaching an agent the operator was not addressing.
            <Composer key={row.target.sessionKey} rowKey={rowKey} target={row.target} waiting={false} composing setComposing={setComposing} common={common} />
          )}
        </Detail>
      )}
      <RowReply rowKey={rowKey} target={row.target} common={common} hue={hue} inset={inset} />
    </div>
  );
}

function receiptCounts(counts: ReceiptCounts) {
  return [
    counts.okRuns && `${counts.okRuns} completed`,
    counts.failedRuns && `${counts.failedRuns} failed`,
    counts.skippedRuns && `${counts.skippedRuns} skipped`,
    counts.unknownRuns && `${counts.unknownRuns} unknown`,
    counts.manualRuns && `${counts.manualRuns} manual`,
  ].filter(Boolean).join(' · ');
}

/** One receipt summary per listed job, independent of the board's current failures. */
function CronsOk({
  rows,
  counts,
  partial,
  alone,
  open,
  onToggle,
  expanded,
  onToggleRow,
  common,
}: {
  rows: DayRow[];
  counts: ReceiptCounts;
  partial: boolean;
  alone: boolean;
  open: boolean;
  onToggle: () => void;
  expanded: ReadonlySet<string>;
  onToggleRow: (key: string) => void;
  common: RowCommon;
}) {
  const { compact, now, nameOf } = common;
  const label = `Cron receipts · ${receiptCounts(counts)}${partial ? ' · partial' : ''}`;
  return (
    <div data-testid="today-crons-ok" className={cn('flex min-w-0 flex-col', compact && 'border-b border-border')}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={cn(ROW_BUTTON, 'items-center text-[0.8rem] text-muted-foreground', compact ? 'min-h-[2.933rem] gap-3 pr-4' : 'min-h-7 gap-2.5 rounded-[3px] pr-1')}
        style={{ paddingLeft: `${titleInset(compact, { time: !alone })}rem` }}
      >
        <span className="min-w-0 flex-1">{label}</span>
        <ChevronRight size={14} aria-hidden="true" className={cn('shrink-0 transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')} />
      </button>
      {open && rows.map((row, index) => {
        const rowOpen = expanded.has(`done:${row.key}`);
        return (
          <div key={row.key} className="flex min-w-0 flex-col">
            <button
              type="button"
              data-testid="today-cron-ok-row"
              aria-expanded={rowOpen}
              onClick={() => onToggleRow(`done:${row.key}`)}
              className={rowButtonClass(compact)}
              style={{ paddingLeft: `${rowInset(compact)}rem` }}
            >
              <TimeCell at={row.at} show={index === 0 || formatClock(rows[index - 1].at) !== formatClock(row.at)} />
              <PaneSlot><Pane state="off" label="Cron receipt" /></PaneSlot>
              <span className={cn('flex min-w-0 flex-1 flex-col', compact && 'gap-0.5')}>
                <span className={cn('min-w-0 text-foreground', compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]', !rowOpen && (compact ? 'line-clamp-2' : 'truncate'))}>{row.title}</span>
                <span className={cn('min-w-0 text-muted-foreground', compact ? 'text-[0.867rem]' : 'text-[0.8rem]', 'break-words')}>
                  {row.cron && receiptCounts(row.cron)}{row.cron?.partial && ' · partial'}
                </span>
              </span>
              <Chevron open={rowOpen} compact={compact} />
            </button>
            {rowOpen && (
              <Detail inset={titleInset(compact, { time: true })} compact={compact}>
                <CronFacts row={row} now={now} nameOf={nameOf} />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <button type="button" onClick={() => common.onOpen({ type: 'cron', id: row.cronId! })} className={variantClass('text', compact)}>Open cron</button>
                </div>
              </Detail>
            )}
          </div>
        );
      })}
    </div>
  );
}

function endWord(status: string): string {
  switch (status) {
    case 'timeout':
      return 'Timed out';
    case 'killed':
      return 'Stopped';
    case 'interrupted':
      return 'Interrupted';
    case 'failed':
      return 'Failed';
    default:
      return 'Finished';
  }
}

function ChatRowView({
  row,
  depth,
  newKeys,
  expanded,
  onToggle,
  setOpen,
  summaries,
  ...common
}: RowCommon & {
  row: ChatRow;
  depth: number;
  newKeys: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  setOpen: (key: string, open: boolean) => void;
  summaries: Record<string, ThreadSummary>;
}) {
  const { compact, now, onOpen, hueFor } = common;
  const [composing, setComposing] = useState(false);
  const hue = row.agentId ? hueFor(row.agentId) : undefined;
  const rowKey = `chat:${row.key}`;
  const open = expanded.has(rowKey);
  const summary = summaries[row.key];
  // Whose turn it is comes from the board, the same answer Now gives.
  const turn = row.turn;
  const inset = titleInset(compact, { time: false, depth });

  let pane: { state: 'operator' | 'live' | 'error' | 'off'; label: string };
  if (turn === 'failing' || row.failed) pane = { state: 'error', label: 'Failed' };
  else if (turn === 'working') pane = { state: 'live', label: 'Working' };
  else if (turn === 'waiting') pane = { state: 'operator', label: 'Waiting on you' };
  else pane = { state: 'off', label: row.ended ? 'Finished' : 'Idle' };

  // A waiting chat says what it asks; any other says what it is about.
  const gist = row.ask ?? (summary?.text ? firstSentence(summary.text) : undefined);
  // Its summary is still being written: the gist's line shimmers where the sentence will land.
  const awaiting = common.awaitingSummary(row.key);
  // An ended subagent says how it ended; anything else says when it last moved.
  const endLine = row.end ? `${endWord(row.end.status)} ${formatDayClock(row.end.at, now)}` : undefined;
  // The desktop prints the time beside the name; a phone says the age here instead, a Working chat
  // too, so "Working" says whether it last moved seconds or hours ago.
  const age = compact && !endLine ? ago(row.lastActivity, now) : undefined;
  const meta = [row.needs ? `${row.needs} on Now` : undefined, endLine, age].filter(Boolean).join(' · ');
  const waiting = turn === 'waiting';
  const replyFirst = waiting && !row.target.ask;

  const startReply = () => {
    setOpen(rowKey, true);
    setComposing(true);
  };

  return (
    <div className="flex min-w-0 flex-col">
      <div
        data-testid="today-chat-row"
        data-agent={row.agentId}
        data-at={row.lastActivity}
        data-lane={turn ?? undefined}
        className={cn('flex min-w-0 flex-col', compact && 'border-b border-border')}
      >
        <div className={cn('flex min-w-0 items-center gap-2', compact ? 'pr-4' : 'pr-1')}>
          <button
            type="button"
            data-testid="today-chat"
            aria-expanded={open}
            onClick={() => onToggle(rowKey)}
            className={cn(rowButtonClass(compact), compact && 'pr-0')}
            style={{ paddingLeft: `${rowInset(compact, depth)}rem` }}
          >
            {/* Idle chats keep their family hue; finished runs go dark. */}
            <PaneSlot><Pane state={pane.state} hue={pane.state === 'off' && !row.ended ? hue : undefined} label={pane.label} /></PaneSlot>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-x-2">
                <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  <span
                    className={cn(
                      'min-w-0',
                      compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]',
                      // A top-level chat is named for its agent: the names face, in its hue.
                      row.topLevel ? cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground') : 'font-medium text-foreground',
                    )}
                    style={row.topLevel ? nameHueStyle(hue) : undefined}
                  >
                    {row.title}
                  </span>
                  {row.channel && !row.title.toLowerCase().includes(row.channel.toLowerCase()) && (
                    <span className="text-[0.8rem] text-muted-foreground">{channelName(row.channel)}</span>
                  )}
                  {newKeys.has(row.key) && <NewTag />}
                </span>
                {/* A fixed right column for whose turn it is and when, so every row lines up. */}
                <span className={cn('shrink-0 items-baseline', compact ? 'flex' : 'grid grid-cols-[7.5rem_4.5rem] justify-items-end')}>
                  {(turn === 'waiting' || turn === 'working') ? (
                    <span data-testid="today-turn" className={cn('text-[0.8rem]', waiting ? 'text-operator-text' : 'text-live-text')}>
                      {waiting ? 'Waiting on you' : 'Working'}
                    </span>
                  ) : !compact && <span />}
                  {/* Working rows say how long since they last moved; the rest, when. */}
                  {!compact && (
                    <span data-testid="today-chat-when" className="font-mono text-[0.8rem] tabular text-muted-foreground">
                      {turn === 'working' || row.running ? ago(row.lastActivity, now) : formatClock(row.lastActivity)}
                    </span>
                  )}
                </span>
              </span>
              {/* The first sentence of what happened, whole; the open row shows all of it. */}
              {gist && !open && (
                <span data-testid="today-gist" className="min-w-0 animate-fade-in text-[0.867rem] leading-snug text-foreground">
                  {gist}
                </span>
              )}
              {!gist && !open && row.end?.error && (
                <span className="min-w-0 font-mono text-[0.8rem] text-destructive">{row.end.error}</span>
              )}
              {!gist && !open && !row.end?.error && awaiting && (
                <SummaryShimmer className="text-[0.867rem] leading-snug" widths={[gistShimmerWidth(row.key)]} />
              )}
              {meta && (
                <span className="min-w-0 text-[0.8rem] text-muted-foreground">
                  <Clocked text={meta} />
                </span>
              )}
            </span>
            <Chevron open={open} compact={compact} />
          </button>
        </div>
        {/* Reply sits under the gist on the title's edge on desktop, full width on a phone, open or not. */}
        {replyFirst && !(open && composing) && (
          <div className={cn('pb-2', compact ? 'px-4' : 'pr-1')} style={compact ? undefined : { paddingLeft: `${inset}rem` }}>
            <button type="button" onClick={startReply} className={cn(variantClass('outline', compact), compact && 'w-full')}>Reply</button>
          </div>
        )}
        {open && (
          <Detail inset={inset} compact={compact}>
            {row.end?.error && <p className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8rem] text-destructive">{row.end.error}</p>}
            {row.ask && (
              <p data-testid="today-ask" className="m-0 max-w-[72ch] text-[1rem] leading-relaxed text-foreground">{row.ask}</p>
            )}
            <WhatHappened summary={summary} awaiting={awaiting} />
            {composing ? (
              <Composer key={row.target.sessionKey} rowKey={rowKey} target={row.target} waiting={waiting} composing setComposing={setComposing} common={common} />
            ) : (
              // Open in chat, then Nudge or Ask; Reply, when it leads, is in the row's slot.
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <button type="button" onClick={() => onOpen({ type: 'session', key: row.key })} className={variantClass('text', compact)}>
                  Open in chat
                </button>
                {!replyFirst && <Composer rowKey={rowKey} target={row.target} waiting={false} composing={false} setComposing={setComposing} common={common} />}
              </div>
            )}
          </Detail>
        )}
        <RowReply rowKey={rowKey} target={row.target} common={common} hue={hue} inset={inset} />
      </div>
      {row.children.map((child) => (
        <ChatRowView
          key={child.key}
          row={child}
          depth={depth + 1}
          newKeys={newKeys}
          expanded={expanded}
          onToggle={onToggle}
          setOpen={setOpen}
          summaries={summaries}
          {...common}
        />
      ))}
      {row.finished.length > 0 && (
        <FinishedRuns
          row={row}
          depth={depth + 1}
          newKeys={newKeys}
          expanded={expanded}
          onToggle={onToggle}
          setOpen={setOpen}
          summaries={summaries}
          {...common}
        />
      )}
    </div>
  );
}

/** Runs under a chat that finished fine, as one quiet line ("3 runs finished 17:10") that opens to their rows. */
function FinishedRuns({
  row,
  depth,
  newKeys,
  expanded,
  onToggle,
  setOpen,
  summaries,
  ...common
}: RowCommon & {
  row: ChatRow;
  depth: number;
  newKeys: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  setOpen: (key: string, open: boolean) => void;
  summaries: Record<string, ThreadSummary>;
}) {
  const { compact } = common;
  const lineKey = `runs:${row.key}`;
  const open = expanded.has(lineKey);
  const runs = row.finished;
  const last = runs[0].end?.at ?? runs[0].lastActivity;
  const label = `${runs.length} ${runs.length === 1 ? 'run' : 'runs'} finished ${formatClock(last)}`;
  return (
    <div data-testid="today-finished-runs" className={cn('flex min-w-0 flex-col', compact && 'border-b border-border')}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(lineKey)}
        className={cn(ROW_BUTTON, 'items-center text-[0.8rem] text-muted-foreground', compact ? 'min-h-[2.933rem] gap-3 pr-4' : 'min-h-7 gap-2.5 rounded-[3px] pr-1')}
        style={{ paddingLeft: `${titleInset(compact, { time: false, depth })}rem` }}
      >
        <span className="min-w-0 flex-1"><Clocked text={label} /></span>
        <ChevronRight size={14} aria-hidden="true" className={cn('shrink-0 transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')} />
      </button>
      {open && runs.map((run) => (
        <ChatRowView
          key={run.key}
          row={run}
          depth={depth}
          newKeys={newKeys}
          expanded={expanded}
          onToggle={onToggle}
          setOpen={setOpen}
          summaries={summaries}
          {...common}
        />
      ))}
    </div>
  );
}
