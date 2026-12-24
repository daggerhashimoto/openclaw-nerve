/**
 * The Desk: what needs the operator now, the work under way, and a chat that opens in place.
 *
 * This holds what the Desk knows and does: the sources and the board made of them, the order that never
 * changes under the reader, what counts as new, the actions with their time for Undo, the keys, and what a
 * screen reader hears. How any of it looks is in `desk/`.
 *
 * - Left: the first thing that waits, large, then a row for everything else (questions first, then
 *   commands, reviews, proposals and questions from chats, then failures), new replies, what was set aside,
 *   Done today, and the box to ask an agent.
 * - Right: every run under way, Up next, and the way to the crons. A chat takes the place of all three.
 * - Phones have one column in the order of the work: what waits, what runs, what is done.
 */

import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { endWords } from '@/features/approvals/chatApprovals';
import { chatNames } from '@/features/chat/chatNames';
import { optionValue, type QuestionPrompt } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { useAgents } from '@/features/sessions/useAgents';
import {
  getGivenAgentName, getSessionAgentId, isCronRunSessionKey, isCronSessionKey, isPlaceholderIdentityName, isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import { useCronRuns } from '@/features/workspace/hooks/useCronRuns';
import { asideOf, publishSignals } from '@/features/workspace/panel/signals';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { timeAgo } from '@/lib/formatting';
import { isFresh } from '@/lib/freshPress';
import { isGranularLive, isSessionLive } from '@/lib/paneState';
import { getSessionKey, type Session } from '@/types';
import { commandInSight } from './approvalCommand';
import { placeArrivals } from './arrivals';
import { useAttentionJump, useAttentionSegment, type AttentionSegment } from './attentionSegment';
import { fleetThings, publishBoardFleet, type FleetThings } from './boardFleet';
import { checkedAt, failingItems, kindWord, NOT_CONNECTED, noteLine, reasonFor } from './briefCopy';
import { FAILURE_WINDOW_MS, FIRST_RUN_WINDOW_MS, sourcesAllLive } from './buildAttention';
import { answeringAsks, askChatKeys, asksRead, buildBoard, chatKeysToday, type AnsweredAsk } from './buildBoard';
import { noteJudgedAsks } from './carriedAsks';
import { answerWindowMs, batchReceiptText, receiptText, useDeferredActions, type ActionSender, type PendingAction } from './deferredActions';
import { DeskBoard } from './desk/DeskBoard';
import { DeskEnvProvider, type DeskEnv } from './desk/deskEnv';
import type { DeskBoardProps } from './desk/boardProps';
import { useDeskColumns } from './desk/heldRows';
import type { LaterControl } from './desk/LaterMenu';
import { PhoneBoard } from './desk/PhoneBoard';
import { deskRows, looseRows, withLoose } from './desk/rows';
import './desk/desk.css';
import { endedCommand, useExecApprovals } from './execApprovals';
import { foldAction, type Fold } from './folds';
import { questionNavKey } from './itemCommands';
import type { ItemView } from './itemPresentation';
import { canDismiss, dismissRequest, isParked, laterKeyOf, laterReceipt, laterRequest, postLater, type LaterChoice } from './later';
import type { ReplyConfig } from './replies';
import { rosterAttention } from './rosterAttention';
import { composeSinceLine, type SinceClause } from './sinceLine';
import { buildWorkingSlots, slotNavKey, type IdleAgent } from './slots/buildWorkingSlots';
import { summaryAwaited } from './summaryShimmer';
import type { SwipeConfig } from './SwipeRow';
import { startOfLocalDay, WORKING_DAY_HOUR } from './today/buildDay';
import { useToday } from './today/useToday';
import {
  createComposer, createExpandedStore, createLaterMenuStore, findNavItem, focusNavItem, TriageProvider,
  type CommandHandler, type ItemCommand, type Triage,
} from './triage';
import type { AttentionItem, AttentionSource, AttentionSources, OpenTarget, SourceStatus } from './types';
import { useAskBox } from './useAskBox';
import { ACTION_COPY, actionsFor, canGoOut, postAction, type ActionId, type AttentionActionsConfig } from './useAttentionActions';
import { useAttentionSources } from './useAttentionSources';
import { useAttentionSummaries, type ThreadSummary } from './useAttentionSummaries';
import { focusedItem, navItems, useBoardFocus, workKeys } from './useBoardFocus';
import { scrollBehavior, useBoardKeys } from './useBoardKeys';
import { useInlineReplies, type InlineReply } from './useInlineReplies';
import { useKeptScroll } from './useKeptScroll';
import { useLater } from './useLater';
import { POLLED, useBoardClock, useLook, useLostSince, type Polled } from './useLook';
import { useNativeApprovals } from './useNativeApprovals';
import { seenNames } from './failureKeys';
import { useSeen } from './useSeen';
import { createCommittedCell, useStableOrder } from './useStableOrder';

const LOADING: SourceStatus = { state: 'loading' };
const SESSIONS_LIVE: SourceStatus = { state: 'live' };
const DISCONNECTED: SourceStatus = { state: 'error', error: NOT_CONNECTED };
/** The session list over a dropped line, as old as the drop. */
const keptSince = (at: number | null | undefined): SourceStatus => (at == null ? DISCONNECTED : { ...DISCONNECTED, checkedAt: at });
const SWIPE_ACTIONS = new Set<ActionId>(['approve', 'approve-proposal', 'allow-once', 'retry', 'run-cron']);
/** Actions after which the item stays on the board: it left by what they did, not by a new read. */
const STAYS_LISTED = new Set<ActionId>(['later', 'mark-seen']);
const HIT_MS = 1_600;
/** Keys that answer or end something. The others only show more of it. */
const DECIDES = new Set<ItemCommand>(['primary', 'reject', 'seen', 'pause', 'stop']);
const MAX_SUMMARY_KEYS = 50;
const SENTENCE_HIDDEN_KEY = 'nerve:attention:briefHidden';
const EMPTY: ReadonlySet<string> = new Set();
/** Where the focus goes when nothing is left to go on with. */
const TOP = ['attention-needs-you', 'attention-headline'];

function toMs(value: unknown): number | undefined {
  const seconds = (n: number) => (n > 0 && n < 1e12 ? n * 1000 : n);
  if (typeof value === 'number' && Number.isFinite(value)) return seconds(value);
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (Number.isFinite(Number(value))) return seconds(Number(value));
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function sessionActivityMs(session: Session | undefined): number {
  if (!session) return 0;
  return Math.max(0, ...[session.updatedAt, session.lastActivityAt, session.lastActivity, session.endedAt].map((at) => toMs(at) ?? 0));
}

function nextLocalHour(after: number, hour: number): number {
  const date = new Date(after);
  date.setHours(hour, 0, 0, 0);
  if (date.getTime() <= after) {
    date.setDate(date.getDate() + 1);
    date.setHours(hour, 0, 0, 0);
  }
  return date.getTime();
}

function readSentenceHidden(): boolean {
  try {
    return localStorage.getItem(SENTENCE_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSentenceHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(SENTENCE_HIDDEN_KEY, '1');
    else localStorage.removeItem(SENTENCE_HIDDEN_KEY);
  } catch {
    // Not remembered: it holds for this page
  }
}

function answeredSince(status: SourceStatus, at: number): boolean {
  if (status.state === 'loading') return false;
  if (status.state !== 'live') return true;
  return (status.checkedAt ?? 0) > at;
}

/** A question judged from a chat's words yields to the question its agent asked outright: one thing, once. */
function yieldsToPrompt(item: AttentionItem, promptSessionKeys: ReadonlySet<string>): boolean {
  return item.kind === 'ask' && promptSessionKeys.has(item.detail.sessionKey ?? '');
}

/** A decision that the agent of this chat waits for. */
function answersChat({ action, item, batch }: PendingAction, sessionKey: string): boolean {
  if (action === 'later' || action === 'mark-seen') return false;
  return (batch?.members ?? [item]).some(({ detail, open }) => detail.sessionKey === sessionKey || (open?.type === 'session' && open.key === sessionKey));
}

const agentOfPrompt = (prompt: QuestionPrompt): string | undefined =>
  prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);

/** A question as a thing on the board, for its order, Later, Undo and the words about it. */
function questionItem(prompt: QuestionPrompt): AttentionItem {
  return {
    key: questionNavKey(prompt.id),
    source: 'asks',
    sourceId: prompt.id,
    kind: 'ask',
    section: 'decide',
    title: prompt.questions[0]?.question ?? 'A question',
    ownerId: agentOfPrompt(prompt),
    updatedAt: prompt.createdAtMs,
    deadline: prompt.expiresAtMs,
    priority: 'high',
    freshness: 'live',
    open: prompt.sessionKey ? { type: 'session', key: prompt.requesterSessionKey ?? prompt.sessionKey } : null,
    detail: { sessionKey: prompt.sessionKey },
  };
}

/** One number more than the last option leads to the field for an answer of one's own. */
function focusOwnAnswer(card: HTMLElement): boolean {
  const field = card.querySelector<HTMLElement>('.ask-own-text');
  field?.focus();
  return field !== null;
}

/**
 * What stands large. It stays for as long as it waits. Once it was answered or is gone, `rest` holds its
 * place: the next one takes it when its line has left and nobody points at the list.
 */
function useFirst(candidates: readonly string[], epoch: string, prefer: string | null, rest: (key: string) => boolean): { lead?: string; first?: string } {
  const [cell] = useState(() => createCommittedCell<{ epoch: string; key?: string } | null>(null));
  const before = cell.read();
  let key: string | undefined;
  if (prefer !== null && candidates.includes(prefer)) key = prefer;
  else if (before?.key !== undefined && before.epoch === epoch && (candidates.includes(before.key) || rest(before.key))) key = before.key;
  else key = candidates[0];
  useLayoutEffect(() => { cell.commit({ epoch, key }); });
  return { first: key, lead: key !== undefined && candidates.includes(key) ? key : undefined };
}

export interface AttentionViewProps {
  /** The Desk is on screen; its sources are read only while it is. */
  active: boolean;
  /** The phone's one column. */
  compact: boolean;
  kanbanEnabled: boolean;
  onOpen: (target: OpenTarget) => void;
}

const sameProps = (prev: AttentionViewProps, next: AttentionViewProps) =>
  (!prev.active && !next.active)
  || (prev.active === next.active && prev.compact === next.compact && prev.kanbanEnabled === next.kanbanEnabled && prev.onOpen === next.onOpen);

export const AttentionView = memo(function AttentionView(props: AttentionViewProps) {
  return <AttentionViewInner {...props} sessionCtx={useSessionContext()} />;
}, sameProps);

interface InnerProps extends AttentionViewProps {
  sessionCtx: ReturnType<typeof useSessionContext>;
}

const AttentionViewInner = memo(function AttentionViewInner({ active, compact, kanbanEnabled, onOpen, sessionCtx }: InnerProps) {
  const { tasks, proposals, crons, sources: polled, refresh } = useAttentionSources({ active, kanbanEnabled });
  const {
    sessions, sessionsStale = false, sessionsLoading, sessionsReady, sessionsError, sessionsUpdatedAt, refreshSessions,
    agentStatus, streamedTokens, busyState, replyMarkers, agentName: mainAgentName, identityNames,
  } = sessionCtx;
  const questions = useQuestionsContext();
  const gateway = useGateway();
  const { connectionState } = gateway;
  const connected = connectionState === 'connected';
  const online = useOnlineStatus();
  const lostAt = useLostSince();
  // Opened while the line is down, the Desk never saw it go: the chats it shows are as old as that
  const lostSince = connected ? null : lostAt ?? (sessionsStale ? sessionsUpdatedAt ?? null : null);
  const [segment] = useAttentionSegment();
  const jumpNonce = useAttentionJump();
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [resumeSignal, setResumeSignal] = useState(0);
  const [reconnectSignal, setReconnectSignal] = useState(0);
  const [sentenceHidden, setSentenceHidden] = useState(readSentenceHidden);

  const questionsRef = useRef(questions);
  useEffect(() => { questionsRef.current = questions; });
  const lineRef = useRef({ connected, online });
  useLayoutEffect(() => { lineRef.current = { connected, online }; });

  // ─── This look ────────────────────────────────────────────────────────────
  const [staleSummaries, setStaleSummaries] = useState<Record<string, ThreadSummary> | null>(null);
  const summariesRef = useRef<Record<string, ThreadSummary>>({});
  const look = useLook({
    active, polled, sessionsLoading, connected,
    onReturn: () => {
      setStaleSummaries(summariesRef.current);
      setResumeSignal((n) => n + 1);
      refresh();
      void questionsRef.current?.refresh();
    },
  });
  const { waiting, settling, epoch, lastLook, lookStart, sinceDone, setSinceDone, tick, setTick, ask: askAgain } = look;

  const wasConnected = useRef(connected);
  useEffect(() => {
    if (!wasConnected.current && connected) setReconnectSignal((n) => n + 1);
    wasConnected.current = connected;
  }, [connected]);

  const native = useNativeApprovals(active, refreshSignal);
  const progressEnabled = active && connected && !sessionsError && sessionsReady !== false
    && gateway.nativeAttention?.progress && gateway.methods?.has('progressCard.get');
  const approvals = useExecApprovals({ active, connected, signal: refreshSignal });

  const latestSessionAt = useMemo(() => sessions.reduce((max, session) => Math.max(max, sessionActivityMs(session)), 0), [sessions]);
  const baseNow = Math.max(tick, latestSessionAt, approvals.status.checkedAt ?? 0, ...POLLED.map((source) => polled[source].checkedAt ?? 0));
  const dayStart = startOfLocalDay(baseNow);
  // The window of runs moves on with the day, so a tab left open over night stays bounded
  const runWindow = Math.max(dayStart - FAILURE_WINDOW_MS, lastLook ?? Math.max(lookStart, dayStart) - FIRST_RUN_WINDOW_MS);
  const cronRuns = useCronRuns({ active, crons, cronsStatus: polled.crons, dayStart, since: Math.min(runWindow, dayStart), signal: refreshSignal });
  const now = Math.max(baseNow, cronRuns.status.checkedAt ?? 0, cronRuns.dayStatus.checkedAt ?? 0);
  const laterList = useLater({ active, signal: refreshSignal });
  const { seen, status: seenStatus, mark: markSeenKeys } = useSeen({ active, signal: refreshSignal });

  const nextBoundary = useMemo(() => {
    const times = [
      ...[...laterList.entries.values()].flatMap(({ wake, until }) => (wake === 'time' && until !== undefined ? [until] : [])),
      ...sessions.flatMap(({ agentStatus: status }) => (status?.expiresAt === undefined ? [] : [status.expiresAt])),
      ...approvals.approvals.flatMap(({ expiresAt }) => (expiresAt === undefined ? [] : [expiresAt])),
      ...Object.values(questions?.state.prompts ?? {}).flatMap(({ status, expiresAtMs }) => (status === 'pending' && expiresAtMs !== undefined ? [expiresAtMs] : [])),
    ].filter((at) => at > now);
    return Math.min(nextLocalHour(now, 0), nextLocalHour(now, WORKING_DAY_HOUR), ...times);
  }, [laterList.entries, approvals.approvals, questions, now, sessions]);
  useBoardClock(active, nextBoundary, setTick);

  // ─── The board ────────────────────────────────────────────────────────────
  const outage = !connected && lostSince !== null;
  const agentsError = sessionsError || (!sessionsLoading && sessionsReady === false && !sessionsStale ? 'The agents could not be read' : null);
  // The gate holds the order, not the board: asked again, a source keeps its last answer on screen
  const sources = useMemo<AttentionSources>(() => ({
    tasks: polled.tasks,
    proposals: polled.proposals,
    crons: polled.crons,
    sessions: outage ? keptSince(sessionsUpdatedAt) : sessionsLoading ? LOADING : agentsError
      ? { state: 'error', error: agentsError, checkedAt: sessionsUpdatedAt ?? undefined }
      // The line is back, but these are still the rows from before it dropped
      : sessionsStale ? keptSince(sessionsUpdatedAt) : SESSIONS_LIVE,
    approvals: approvals.status.state === 'off' ? approvals.status : outage ? DISCONNECTED : approvals.status,
  }), [polled, sessionsLoading, sessionsStale, outage, agentsError, sessionsUpdatedAt, approvals.status]);

  const agentNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const session of sessions) {
      const key = getSessionKey(session);
      const id = key && isTopLevelAgentSessionKey(key) ? getSessionAgentId(key) : null;
      const given = getGivenAgentName(session);
      if (id && given) names.set(id, given);
      else if (id && session.identityName && !isPlaceholderIdentityName(session.identityName)) names.set(id, session.identityName.trim());
    }
    return names;
  }, [sessions]);

  // While the line is down the board and its counts keep what was asked, and its controls wait
  const knownPrompts = questions?.known ?? questions?.state.prompts;
  const prompts = useMemo(() => Object.values(knownPrompts ?? {})
    .filter(({ status, expiresAtMs }) => status === 'pending' && (expiresAtMs === undefined || expiresAtMs > now))
    .sort((a, b) => a.createdAtMs - b.createdAtMs), [knownPrompts, now]);
  const promptSessionKeys = useMemo(() => new Set(prompts.flatMap(({ sessionKey }) => (sessionKey ? [sessionKey] : []))), [prompts]);
  // Rows kept over a dropped line keep their flags, like everything else the Desk counts from them
  const flags = useMemo(() => (!sessionsError && (sessionsStale || (connected && sessionsReady !== false))
    ? rosterAttention(sessions, now).filter(({ key }) => !promptSessionKeys.has(key)) : []),
  [connected, sessionsStale, sessionsError, sessionsReady, sessions, now, promptSessionKeys]);
  const structured = useMemo(() => new Set([...promptSessionKeys, ...flags.map(({ key }) => key)]), [promptSessionKeys, flags]);
  const plugins = useMemo(
    () => [native.plugins, native.system].flatMap(({ rows, reload }) => rows.map((plugin) => ({ plugin, reload }))),
    [native.plugins, native.system],
  );

  const replyStore = useInlineReplies();
  const chatKeys = useMemo(() => chatKeysToday(sessions, now).filter((key) => !structured.has(key)), [sessions, now, structured]);
  const askKeys = useMemo(() => askChatKeys(sessions, now, laterList.entries).filter((key) => !structured.has(key)), [sessions, now, laterList.entries, structured]);
  const trackedChatKeys = useMemo(() => [...new Set([...askKeys, ...chatKeys])], [askKeys, chatKeys]);
  const baseSummaryKeys = useMemo(() => new Set(trackedChatKeys.slice(0, MAX_SUMMARY_KEYS)), [trackedChatKeys]);
  const [itemSummaryId, setItemSummaryId] = useState('');
  const itemStamps = useMemo(() => new Map(itemSummaryId.split('\n').flatMap((entry) => {
    const cut = entry.lastIndexOf('@');
    return cut > 0 ? [[entry.slice(0, cut), entry.slice(cut + 1)] as const] : [];
  })), [itemSummaryId]);
  const summaryKeys = useMemo(
    () => [...new Set([...itemStamps.keys(), ...trackedChatKeys])].slice(0, MAX_SUMMARY_KEYS),
    [itemStamps, trackedChatKeys],
  );
  const repliesEnded = useSyncExternalStore(replyStore.subscribe, () => summaryKeys.map((key) => replyStore.get(key)?.endedAt ?? '').join('|'));
  const { chatsSignal, keySignals } = useMemo(() => {
    const byKey = new Map(sessions.map((session) => [getSessionKey(session), session] as const));
    const ended = repliesEnded.split('|');
    // A chat at work keeps one stamp: its times roll on with every step, and none of them asks for new words
    const stampOf = (key: string) => {
      const session = byKey.get(key);
      return session && isSessionLive(session, busyState, agentStatus) ? 'live:1' : `${sessionActivityMs(session)}:0`;
    };
    return {
      chatsSignal: trackedChatKeys.map((key) => `${key}:${stampOf(key)}`).join('|'),
      keySignals: Object.fromEntries(summaryKeys.map((key, i) => [key, `${stampOf(key)}:${ended[i] ?? ''}:${itemStamps.get(key) ?? ''}`])),
    };
  }, [trackedChatKeys, summaryKeys, itemStamps, repliesEnded, sessions, busyState, agentStatus]);
  const forceSignal = `${refreshSignal}|${resumeSignal}|${reconnectSignal}`;
  const summaries = useAttentionSummaries({
    active, sessionKeys: summaryKeys, signal: `${forceSignal}|${itemSummaryId}|${repliesEnded}|${chatsSignal}`, forceSignal, keySignals,
  });
  useLayoutEffect(() => { summariesRef.current = summaries; });
  const summariesFailed = sources.sessions.state === 'live' && trackedChatKeys.some((key) => summaries[key]?.status === 'error');
  // The questions read from chats here count in the top bar while another view is open, where none is judged
  useEffect(() => { if (active) noteJudgedAsks(summaries, sessions); }, [active, summaries, sessions]);

  const itemSendsId = useSyncExternalStore(replyStore.subscribe, () => JSON.stringify(replyStore.keys().flatMap((key) => {
    const reply = replyStore.get(key);
    return reply && reply.origin !== 'board' && reply.status !== 'error' ? [[key, reply.id]] : [];
  })));
  const itemSends = useMemo(() => JSON.parse(itemSendsId) as Array<[string, string]>, [itemSendsId]);
  const [answering, setAnswering] = useState<ReadonlyMap<string, AnsweredAsk>>(() => new Map());
  const askedSummaries = useMemo(() => new Set(summaryKeys), [summaryKeys]);

  const [summariesActive, setSummariesActive] = useState(active);
  let stale = staleSummaries;
  if (active !== summariesActive) {
    setSummariesActive(active);
    stale = active ? summaries : null;
    setStaleSummaries(stale);
  } else if (stale !== null && summaries !== stale) {
    stale = null;
    setStaleSummaries(null);
  }
  // The chats whose question was read before: read again, they keep the board as it was meanwhile
  const [readCell] = useState(() => createCommittedCell<ReadonlySet<string>>(new Set()));
  const chatsRead = asksRead(readCell.read(), summaries);
  useLayoutEffect(() => { readCell.commit(chatsRead); });

  const summariesStale = stale !== null && summaries === stale;
  const board = useMemo(() => buildBoard({
    now, lastLook, seen, tasks, proposals, crons, cronRuns: cronRuns.runs, approvals: approvals.approvals, sessions, agentStatus, busyState,
    sources, summaries, summariesStale, summariesAsked: askedSummaries, asksRead: chatsRead, agentNames, later: laterList.entries,
    answering, structured, awaitingSessions: promptSessionKeys,
  }), [
    now, lastLook, seen, tasks, proposals, crons, cronRuns.runs, approvals.approvals, sessions, agentStatus, busyState,
    sources, summaries, summariesStale, askedSummaries, chatsRead, agentNames, laterList.entries, answering, structured, promptSessionKeys,
  ]);
  const nextAnswering = answeringAsks(answering, itemSends, board.brief.decide);
  if (nextAnswering !== answering) setAnswering(nextAnswering);
  const { brief } = board;
  const boardSources = brief.sources;

  // ─── Its order ────────────────────────────────────────────────────────────
  const approvalsSettled = approvals.status.state !== 'loading' || !connected;
  const [asksCell] = useState(() => createCommittedCell<number | null>(null));
  const asksSettledIn = boardSources.asks?.state !== 'loading' ? epoch : asksCell.read();
  useLayoutEffect(() => { asksCell.commit(asksSettledIn); });
  const asksSettled = asksSettledIn === epoch;
  const asksEpoch = `${epoch}:${asksSettled ? 'settled' : 'loading'}`;
  const decideEpoch = `${asksEpoch}:${approvalsSettled ? 'settled' : 'loading'}`;

  const approvalItems = useMemo(() => brief.decide.filter(({ kind }) => kind === 'approval'), [brief]);
  const otherDecisions = useMemo(() => brief.decide.filter((item) => item.kind !== 'approval' && !yieldsToPrompt(item, promptSessionKeys)), [brief, promptSessionKeys]);
  const activeQuestions = useMemo(() => prompts.filter((prompt) => {
    const entry = laterList.entries.get(questionNavKey(prompt.id));
    return !(entry && isParked(entry, prompt.createdAtMs, now));
  }), [prompts, laterList.entries, now]);
  const questionItems = useMemo(() => activeQuestions.map(questionItem), [activeQuestions]);
  const approvalOrder = useStableOrder(approvalItems, decideEpoch);
  const decisionOrder = useStableOrder(otherDecisions, asksEpoch);
  const failingOrder = useStableOrder(brief.blocked, epoch);
  const finishedOrder = useStableOrder(brief.finished, epoch);
  const questionOrder = useStableOrder(questionItems, epoch);
  const newKeys = useMemo(() => new Set([
    ...approvalOrder.newKeys, ...decisionOrder.newKeys, ...failingOrder.newKeys,
    // One from before this look only took its time to be read
    ...questionItems.filter(({ key, updatedAt }) => questionOrder.newKeys.has(key) && updatedAt > lookStart).map(({ key }) => key),
  ]), [approvalOrder, decisionOrder, failingOrder, questionOrder, questionItems, lookStart]);

  // ─── What was done, and its time for Undo ─────────────────────────────────
  const { rpc } = gateway;
  const putLater = laterList.put;
  const seenTogether = useRef<string[]>([]);
  const sendAction = useCallback<ActionSender>(async (item, action, note, { keepalive, later, answer }) => {
    if (action === 'later') {
      if (!later) throw new Error('no time was given');
      putLater(await postLater(later, keepalive));
      return;
    }
    if (action === 'mark-seen') {
      // All that are marked together go up in one request
      const isFirst = seenTogether.current.length === 0;
      seenTogether.current.push(...seenNames(item));
      if (isFirst) queueMicrotask(() => markSeenKeys(seenTogether.current.splice(0)));
      return;
    }
    if (action === 'skip-question' || action === 'answer-question') {
      const api = questionsRef.current;
      if (!api) throw new Error('questions are not available');
      if (await (action === 'skip-question' ? api.skip(item.sourceId) : api.submit(item.sourceId, answer))) return;
      if (!lineRef.current.connected) throw new Error('the line went down before it was taken');
      // Not taken: the gateway refused it, or the question ended elsewhere meanwhile
      const { prompts: known, errors } = questionsRef.current?.state ?? {};
      throw new Error(known?.[item.sourceId]?.status === 'pending' ? errors?.[item.sourceId] ?? 'the gateway did not take it' : 'the question had already ended');
    }
    try {
      return await postAction(item, action, note, rpc, { keepalive });
    } catch (error) {
      const end = item.kind === 'approval' ? endedCommand(item.sourceId) : undefined;
      throw end ? new Error(endWords(end)) : error;
    }
  }, [rpc, putLater, markSeenKeys]);
  // Undo is only here, so what waits for it goes out as soon as the Desk leaves the screen
  const deferred = useDeferredActions(sendAction, active);
  useEffect(() => { deferred.setGate((action) => canGoOut(action, lineRef.current)); }, [deferred]);
  useSyncExternalStore(deferred.subscribe, deferred.version);
  const sentVersion = useSyncExternalStore(deferred.subscribe, deferred.sentVersion);
  const { pendingOf } = deferred;

  const statusFor = (source: AttentionSource): SourceStatus => {
    if (source === 'approvals') return approvals.status;
    if (source === 'sessions') return SESSIONS_LIVE;
    return source === 'asks' ? boardSources.asks ?? SESSIONS_LIVE : polled[source as Polled];
  };
  /** Sent, and not read again since: it is off the board though the source still lists it. */
  const isHidden = useCallback((item: AttentionItem) => {
    const sent = deferred.sentOf(item.key);
    return Boolean(sent) && !STAYS_LISTED.has(sent!.action) && !answeredSince(statusFor(item.source), sent!.at);
    // The store keeps its identity, and sentVersion changes only when something went out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deferred, sentVersion, approvals.status, boardSources.asks, polled]);

  const parkedQuestions = useMemo(() => prompts.flatMap((prompt) => {
    const entry = laterList.entries.get(questionNavKey(prompt.id));
    return entry && isParked(entry, prompt.createdAtMs, now) ? [{ item: questionItem(prompt), entry, lane: 'waiting' as const }] : [];
  }), [prompts, laterList.entries, now]);
  const parked = useMemo(() => [...parkedQuestions, ...board.later], [parkedQuestions, board.later]);
  // Set aside in this look, so that it comes back to its place and not as something new
  const [parkedSeen, setParkedSeen] = useState<{ epoch: number; keys: ReadonlySet<string> }>(() => ({ epoch, keys: new Set() }));
  let knownParked = parkedSeen.epoch === epoch ? parkedSeen.keys : EMPTY;
  if (parkedSeen.epoch !== epoch || parked.some(({ item }) => !knownParked.has(item.key))) {
    knownParked = new Set([...knownParked, ...parked.map(({ item }) => item.key)]);
    setParkedSeen({ epoch, keys: knownParked });
  }

  // ─── What is new waits behind "2 new" ─────────────────────────────────────
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(EMPTY);
  const [shown, setShown] = useState(0);
  const [newQuestions, setNewQuestions] = useState(0);
  const listed = [...questionOrder.items, ...approvalOrder.items, ...decisionOrder.items, ...failingItems(failingOrder.items)].filter((item) => !isHidden(item));
  const replyingIn = new Set(itemSends.map(([key]) => key));
  const arrivals = settling ? [] : listed.filter(({ key }) => newKeys.has(key) && !revealed.has(key));
  const standing = listed.length - arrivals.length + plugins.length + flags.length;
  const reveal = arrivals.filter((item) => standing === 0
    || knownParked.has(item.key)
    // The next question of a chat that is being answered from here belongs to that answer
    || (item.kind === 'ask' && item.source === 'asks' && replyingIn.has(item.detail.sessionKey ?? '')));
  if (reveal.length > 0) setRevealed(new Set([...revealed, ...reveal.map(({ key }) => key)]));
  const heldKey = arrivals.filter((item) => !reveal.includes(item)).map(({ key }) => key).join('\n');
  const held = useMemo<ReadonlySet<string>>(() => (heldKey ? new Set(heldKey.split('\n')) : EMPTY), [heldKey]);
  const place = (stable: AttentionItem[], ranked: AttentionItem[], added: ReadonlySet<string>) =>
    (settling ? stable : placeArrivals(stable, ranked, added, held)).filter((item) => !isHidden(item));
  const decide = [...place(approvalOrder.items, approvalItems, approvalOrder.newKeys), ...place(decisionOrder.items, otherDecisions, decisionOrder.newKeys)];
  const failing = failingItems(place(failingOrder.items, brief.blocked, failingOrder.newKeys));
  const shownQuestions = activeQuestions.filter((prompt) => !held.has(questionNavKey(prompt.id)) && !isHidden(questionItem(prompt)))
    .map((prompt) => ({ prompt, item: questionItems.find(({ key }) => key === questionNavKey(prompt.id)) ?? questionItem(prompt) }));

  const free = (item: AttentionItem) => !pendingOf(item.key);
  /** Nothing about it is on its way: what could not be sent waits as before. */
  const waits = ({ key }: Pick<AttentionItem, 'key'>) => (pendingOf(key)?.status ?? 'unsent') === 'unsent';
  const pendingQuestions = activeQuestions.filter(({ id }) => pendingOf(questionNavKey(id))).map(({ id }) => id).join('\n');
  // Not set aside and not on their way out: these the box may answer
  const openQuestions = useMemo(() => {
    const out = new Set(pendingQuestions.split('\n'));
    return activeQuestions.filter(({ id }) => !out.has(id));
  }, [activeQuestions, pendingQuestions]);

  // ─── What stands large ────────────────────────────────────────────────────
  const { column, focused, area } = useDeskColumns();
  // Nothing is held in its place before everything was read once
  const pointed = !compact && !settling && column === 'left';
  const waitingFirst = [
    ...shownQuestions.map(({ item }) => item).filter(free),
    ...decide.filter((item) => free(item) && !board.answered.has(item.key)),
  ].map(({ key }) => key);
  // A failure is large only when nothing else waits
  const candidates = waitingFirst.length > 0 || plugins.length > 0 || flags.length > 0 ? waitingFirst : failing.filter(free).map(({ key }) => key);
  const [prefer, setPrefer] = useState<string | null>(null);
  const { first, lead } = useFirst(candidates, `${decideEpoch}:${newQuestions}`, prefer, (key) => Boolean(pendingOf(key)) || pointed);

  const slotsBoard = useMemo(() => buildWorkingSlots({
    brief, sessions, agentStatus, busyState, streamedTokens, agentNames, summaries, isHidden, awaiting: promptSessionKeys,
    progress: progressEnabled ? { epoch: gateway.connectionEpoch, refresh: refreshSignal } : undefined,
  }), [brief, sessions, agentStatus, busyState, streamedTokens, agentNames, summaries, isHidden, promptSessionKeys, progressEnabled, gateway.connectionEpoch, refreshSignal]);

  const askBox = useAskBox({
    sessions, agentNames, unknown: sessionsLoading || Boolean(agentsError), waiting: openQuestions, questions, questionsRef, followsLead: compact,
  });

  // ─── Words for people and chats ───────────────────────────────────────────
  const nameOf = useCallback((agentId: string) => agentNames.get(agentId) ?? agentId, [agentNames]);
  const nameOfSession = useCallback((key: string) => {
    const id = getSessionAgentId(key);
    return id ? nameOf(id) : undefined;
  }, [nameOf]);
  const views = useMemo(() => {
    const map = new Map<string, Omit<ItemView, 'isNew'>>();
    for (const item of [...brief.decide, ...brief.blocked, ...brief.finished, ...brief.seen.blocked, ...brief.seen.finished]) {
      const { note } = item.detail;
      map.set(item.key, {
        reason: reasonFor(item, now),
        ownerName: item.ownerId ? nameOf(item.ownerId) : undefined,
        ...(note ? { note: noteLine(nameOf(note.by), note.at, now) } : {}),
      });
    }
    return map;
  }, [brief, nameOf, now]);
  const viewOf = (item: AttentionItem): ItemView => ({ ...(views.get(item.key) ?? { reason: '' }), isNew: !settling && newKeys.has(item.key) });

  const [announcement, setAnnouncement] = useState('');
  // The same words twice are heard twice only when they differ
  const announce = useCallback((text: string) => setAnnouncement((before) => (before === text ? `${text}\u00a0` : text)), []);

  // ─── Keys and focus ───────────────────────────────────────────────────────
  const rootRef = useRef<HTMLDivElement>(null);
  const focus = useBoardFocus(rootRef, compact);
  useKeptScroll(rootRef, active, compact);
  const askFocus = focus.ask;
  const registry = useRef(new Map<string, CommandHandler>());
  const register = useCallback((key: string, handler: CommandHandler) => {
    registry.current.set(key, handler);
    return () => { if (registry.current.get(key) === handler) registry.current.delete(key); };
  }, []);
  const [expandedStore] = useState(createExpandedStore);
  const [, redraw] = useState(0);
  const [laterMenu] = useState(createLaterMenuStore);
  const [composer] = useState(() => createComposer((key) => { focusNavItem(document, key); }));

  const { reload: reloadApprovals, forget: forgetApproval } = approvals;
  useEffect(() => {
    deferred.setEvents({
      onSent: (entry, items) => {
        if (STAYS_LISTED.has(entry.action)) return;
        const answered = items.filter(({ kind }) => kind === 'approval');
        for (const item of answered) forgetApproval(item.sourceId);
        if (answered.length > 0) reloadApprovals();
        if (answered.length < items.length) refresh();
      },
      onUnsent: ({ action, item, batch, receipt }) => {
        announce(`Not sent, because the line is down: ${batch ? receipt ?? 'a group' : `${ACTION_COPY[action].label}, ‘${item.title}’`}.`);
      },
      onFailed: (entry, error) => {
        // The words are not lost with the request
        if (entry.action === 'request-changes' && entry.note) composer.setDraft(entry.key, 'note', entry.note);
        announce(error.replace(/^(Could not [^:]+):/, `$1 ‘${entry.item.title}’:`));
        if (entry.action !== 'later') refresh();
      },
    });
  }, [deferred, forgetApproval, reloadApprovals, refresh, announce, composer]);

  // What was decided for a chat goes out before a message to it, so that both arrive in the order they were made
  useEffect(() => {
    replyStore.setBefore((sessionKey) => {
      const keys = deferred.pending().filter((entry) => answersChat(entry, sessionKey)).map(({ key }) => key);
      return keys.length > 0 ? deferred.sendNow(keys) : null;
    });
  }, [replyStore, deferred]);

  // One that could not be sent, and whose item ended elsewhere meanwhile, has nobody left to go to
  const questionsRead = connected && questions?.listed !== false;
  const over = deferred.pending().flatMap(({ key, status, item, batch }) => {
    if (status !== 'unsent' || batch) return [];
    if (item.key === questionNavKey(item.sourceId)) return questionsRead && questions && questions.state.prompts[item.sourceId]?.status !== 'pending' ? [key] : [];
    const end = item.kind === 'approval' && connected ? endedCommand(item.sourceId) : undefined;
    return end ? [key] : [];
  }).join('\n');
  useEffect(() => {
    for (const key of over ? over.split('\n') : []) deferred.giveUp(key, 'it ended elsewhere while the line was down');
  }, [over, deferred]);

  // What is left to act on, for the words after an action
  const left = [...shownQuestions.map(({ item }) => item), ...decide.filter(({ key }) => !board.answered.has(key)), ...failing].filter(free);
  const latest = useRef({ left, compact, lead, slotsBoard, parked, stampOf: board.stampOf, polled, summaries, online });
  useLayoutEffect(() => { latest.current = { left, compact, lead, slotsBoard, parked, stampOf: board.stampOf, polled, summaries, online }; });

  const wasLarge = useRef(new Set<string>());
  /** After an action: the focus goes on to the next item, and what was done and what is next is said. */
  const goOn = useCallback((item: AttentionItem, said: string) => {
    setSinceDone(true);
    setPrefer(null);
    if (latest.current.lead === item.key) wasLarge.current.add(item.key);
    const current = focusedItem()?.dataset.navKey;
    if (current && current !== item.key && current.startsWith('slot:')) {
      askFocus({ key: current, fallback: [] });
      announce(`${said}. Undo with u.`);
      return;
    }
    const others = latest.current.left.filter(({ key }) => key !== item.key && deferred.pendingOf(key)?.key !== item.key);
    let nextKey: string | undefined;
    if (!latest.current.compact) {
      const keys = workKeys(rootRef.current);
      // The next thing that still waits, or after the last one the first; the lines of what was answered are passed over
      const at = keys.indexOf(item.key);
      nextKey = [...keys.slice(at + 1), ...keys.slice(0, Math.max(0, at))].find((key) => !deferred.pendingOf(key));
      askFocus({ key: nextKey, fallback: TOP });
    }
    const next = others.find(({ key }) => key === nextKey) ?? others[0];
    announce(`${said}. ${next ? `${others.length} left, next: ${kindWord(next)}, ${next.title}.` : 'Nothing else waiting.'}`);
  }, [announce, askFocus, deferred, setSinceDone]);
  const commitNow = useCallback((item: AttentionItem, action: ActionId) => goOn(item, receiptText(action, item.title)), [goOn]);

  const parkLater = useCallback((item: AttentionItem, choice: LaterChoice) => {
    const at = Date.now();
    const request = laterRequest(laterKeyOf(item), choice, at, latest.current.stampOf(item));
    const receipt = laterReceipt(request, at);
    if (deferred.commit(item, 'later', undefined, { later: request, receipt })) goOn(item, `${receipt}: ‘${item.title}’`);
  }, [deferred, goOn]);
  const dismissItem = useCallback((item: AttentionItem) => {
    const receipt = `Dismissed ‘${item.title}’`;
    if (deferred.commit(item, 'later', undefined, { later: dismissRequest(item), receipt })) goOn(item, receipt);
  }, [deferred, goOn]);
  const markSeen = useCallback((item: AttentionItem) => {
    if (deferred.commit(item, 'mark-seen')) commitNow(item, 'mark-seen');
  }, [deferred, commitNow]);
  const markAllSeen = useCallback((items: readonly AttentionItem[]) => {
    const members = items.filter(({ key }) => !deferred.pendingOf(key));
    if (members.length === 0) return;
    if (members.length === 1) {
      markSeen(members[0]);
      return;
    }
    const receipt = `Marked ${members.length} as seen`;
    const group: AttentionItem = { ...members[0], key: `seen:${members[0].key}`, ownerId: undefined, title: `${members.length} failures` };
    if (deferred.commit(group, 'mark-seen', undefined, { batch: { members, who: '' }, receipt })) goOn(group, receipt);
  }, [deferred, goOn, markSeen]);

  /** A failure was seen: its line goes, and the focus on to the next one. */
  const clearError = useCallback((key: string) => {
    const keys = workKeys(rootRef.current);
    const at = keys.indexOf(key);
    deferred.clearError(key);
    askFocus({ key: keys[at + 1] ?? keys[at - 1], fallback: TOP });
  }, [deferred, askFocus]);

  const skipQuestion = useCallback((prompt: QuestionPrompt) => {
    const item = questionItem(prompt);
    if (deferred.commit(item, 'skip-question')) commitNow(item, 'skip-question');
  }, [deferred, commitNow]);
  const answerQuestion = useCallback((prompt: QuestionPrompt) => {
    const item = questionItem(prompt);
    // A question about to run out cannot wait: its answer would come too late
    const waitMs = answerWindowMs(prompt.expiresAtMs, Date.now());
    const answer = questionsRef.current?.state.drafts[prompt.id];
    if (deferred.commit(item, 'answer-question', undefined, { waitMs, ...(answer ? { answer } : {}) })) commitNow(item, 'answer-question');
  }, [deferred, commitNow]);
  const laterFor = (item: AttentionItem): LaterControl => ({
    itemKey: item.key,
    setOpen: (open) => laterMenu.setOpen(item.key, open),
    choose: (choice) => parkLater(item, choice),
    now,
    ...(canDismiss(item) ? { dismiss: () => dismissItem(item) } : {}),
    ...(item.section === 'blocked' ? { dismiss: () => markSeen(item), dismissLabel: 'Mark seen', dismissAriaLabel: `Mark ${item.title} seen` } : {}),
  });

  const { bringBack: wake } = laterList;
  const bringBack = useCallback((key: string) => {
    const entry = latest.current.parked.find(({ item }) => item.key === key);
    const woke = wake(entry?.entry.key ?? key);
    if (woke === null) {
      if (entry) announce(`Could not bring back ‘${entry.item.title}’ while offline.`);
      return;
    }
    setTick(woke);
    setRevealed((before) => new Set([...before, key]));
    askFocus({ key, fallback: TOP });
    if (entry) announce(`‘${entry.item.title}’ is back.`);
  }, [wake, announce, askFocus, setTick]);

  const approveAll = (fold: Fold) => {
    const action = foldAction(fold);
    const members = fold.items.filter(free);
    if (members.length === 0) return;
    const who = nameOf(fold.agentId);
    const receipt = batchReceiptText(action, members.length, who);
    const group: AttentionItem = { ...members[0], key: fold.key, title: `${members.length} from ${who}` };
    if (deferred.commit(group, action, undefined, { batch: { members, who }, receipt })) goOn(group, receipt);
  };

  const undo = useCallback((key?: string) => {
    const entry = deferred.undo(key);
    if (!entry) {
      if (key === undefined) announce('Nothing to undo.');
      return;
    }
    // What stood large stands large again; a row goes back to its place
    if (wasLarge.current.delete(entry.key)) setPrefer(entry.key);
    if (entry.action === 'request-changes' && entry.note) composer.setDraft(entry.key, 'note', entry.note);
    const slot = latest.current.slotsBoard.groups.flatMap(({ slots }) => slots).find(({ stopItem }) => stopItem?.key === entry.key);
    askFocus({ key: slot ? slotNavKey(slot) : entry.key, fallback: [] });
    announce(`Undone. ‘${entry.item.title}’ is back.`);
  }, [deferred, announce, askFocus, composer]);
  // The place of what came back is only asked for once
  useEffect(() => {
    if (prefer !== null && lead === prefer) setPrefer(null);
  }, [prefer, lead]);

  const swipeFor = (item: AttentionItem): SwipeConfig | undefined => {
    if (!compact) return undefined;
    const run = () => { registry.current.get(item.key)?.('primary'); };
    const { primary } = actionsFor(item, kanbanEnabled);
    const closed = !commandInSight(item) && !expandedStore.has(item.key);
    const right = item.kind === 'ask'
      ? { label: 'Reply', run }
      : primary && SWIPE_ACTIONS.has(primary) ? { label: closed ? 'Show command' : ACTION_COPY[primary].label, run } : null;
    return { right, left: { label: 'Later in 1 hour', run: () => parkLater(item, 'hour') } };
  };

  const onDone = useCallback((item: AttentionItem) => {
    if (item.kind === 'approval') reloadApprovals();
    else refresh();
  }, [reloadApprovals, refresh]);
  const actions = useMemo<AttentionActionsConfig>(
    () => ({ kanbanEnabled, rpc, connected, online, deferred, onCommit: commitNow, onDone }),
    [kanbanEnabled, rpc, connected, online, deferred, commitNow, onDone],
  );

  // A message goes to one of the listed chats, so it waits for the new connection's list as well
  const connecting = connectionState === 'connecting' || connectionState === 'reconnecting' || sessionsStale;
  const replies = useMemo<ReplyConfig>(
    () => ({ store: replyStore, connected: connected && !sessionsStale, connecting, nameOf: nameOfSession }),
    [replyStore, connected, sessionsStale, connecting, nameOfSession],
  );
  const replyName = useRef(nameOfSession);
  useEffect(() => { replyName.current = nameOfSession; });
  useEffect(() => {
    const states = new Map<string, InlineReply['status']>();
    return replyStore.subscribe(() => {
      const keys = replyStore.keys();
      for (const key of states.keys()) if (!keys.includes(key)) states.delete(key);
      for (const key of keys) {
        const status = replyStore.get(key)?.status;
        const before = states.get(key);
        if (!status || status === before) continue;
        states.set(key, status);
        if (before === 'working' && status === 'done') announce(`${replyName.current(key) ?? 'The agent'} replied`);
      }
    });
  }, [replyStore, announce]);

  // ─── The chat beside ──────────────────────────────────────────────────────
  const [chat, setChat] = useState<string | null>(null);
  const opener = useRef<string | null>(null);
  const [chatMoved, setChatMoved] = useState(0);
  const showChat = useCallback((sessionKey: string) => {
    if (latest.current.compact) {
      onOpen({ type: 'session', key: sessionKey });
      return;
    }
    opener.current = sessionKey;
    setChat((open) => (open === sessionKey ? null : sessionKey));
    setChatMoved((n) => n + 1);
  }, [onOpen]);
  const closeChat = useCallback(() => {
    setChat(null);
    setChatMoved((n) => n + 1);
  }, []);
  // The keyboard goes with it: into the chat as it opens, and back to what opened it
  useEffect(() => {
    if (chatMoved === 0) return;
    const root = rootRef.current;
    if (chat) root?.querySelector<HTMLElement>('[data-chat-title]')?.focus({ preventScroll: true });
    else if (!document.activeElement || document.activeElement === document.body) {
      const key = opener.current ? CSS.escape(opener.current) : '';
      const button = root?.querySelector<HTMLElement>(`[data-show-chat="${key}"]`);
      const first = workKeys(root)[0];
      // What it was opened from may be answered by now: then on to what waits
      if (button) button.focus({ preventScroll: true });
      else if (!first || !focusNavItem(root, first)) document.getElementById('attention-headline')?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each time it opens or closes
  }, [chatMoved]);

  const agents = useAgents();
  const people = useMemo(() => new Map(agents.map(({ id, name, letters }) => [id, { name, letters }])), [agents]);
  const person = useCallback((agentId: string | undefined) => {
    if (!agentId) return undefined;
    const known = people.get(agentId);
    return known && !isPlaceholderIdentityName(known.name) ? known : { name: agentNames.get(agentId) ?? agentId, letters: known?.letters ?? agentId.slice(0, 1).toUpperCase() };
  }, [people, agentNames]);
  const names = useRef({ sessions, mainAgentName, identityNames });
  useLayoutEffect(() => { names.current = { sessions, mainAgentName, identityNames }; });
  const chatOf = useCallback((sessionKey: string) => {
    const { sessions: list, mainAgentName: main, identityNames: known } = names.current;
    const { title, kind } = chatNames(sessionKey, list, main, known);
    return { title, kind, main: isTopLevelAgentSessionKey(sessionKey) };
  }, []);
  const env = useMemo<DeskEnv>(
    () => ({ compact, actions, replies, onOpen, showChat, chatOpen: chat, person, chatOf }),
    [compact, actions, replies, onOpen, showChat, chat, person, chatOf],
  );

  // ─── Summaries for what is open ───────────────────────────────────────────
  const readRef = useRef({ baseSummaryKeys, summaries, askedSummaries, online });
  useLayoutEffect(() => { readRef.current = { baseSummaryKeys, summaries, askedSummaries, online }; });
  const readSummary = useCallback((sessionKey: string) => {
    const { summaries: all, askedSummaries: asked, online: on } = readRef.current;
    return { summary: all[sessionKey], awaited: on && summaryAwaited(all[sessionKey], asked.has(sessionKey)) };
  }, []);
  const toggle = useCallback((item: AttentionItem) => {
    const opened = expandedStore.toggle(item.key);
    if (!commandInSight(item)) redraw((n) => n + 1);
    // The board only has to know of it to ask for its chat's words
    else if (opened && item.detail.sessionKey && !readRef.current.baseSummaryKeys.has(item.detail.sessionKey)) startTransition(() => redraw((n) => n + 1));
  }, [expandedStore]);
  const toggleKey = useCallback((key: string) => {
    expandedStore.toggle(key);
    redraw((n) => n + 1);
  }, [expandedStore]);
  const revealKeys = useCallback((keys: readonly string[]) => { if (expandedStore.addAll(keys)) redraw((n) => n + 1); }, [expandedStore]);

  const seenFailing = failingItems(brief.seen.blocked);
  const finished = finishedOrder.items.filter((item) => !isHidden(item));
  const leadItem = lead === undefined ? undefined : [...decide, ...failing].find(({ key }) => key === lead);
  const wanted = [leadItem, ...[...failing, ...decide, ...finished, ...brief.seen.finished, ...seenFailing].filter(({ key }) => expandedStore.has(key))]
    .flatMap((item) => (item?.detail.sessionKey && !baseSummaryKeys.has(item.detail.sessionKey) ? [`${item.detail.sessionKey}@${item.updatedAt}`] : []));
  const nextSummaryId = [...new Set(wanted)].slice(0, MAX_SUMMARY_KEYS).join('\n');
  useEffect(() => { startTransition(() => setItemSummaryId(nextSummaryId)); }, [nextSummaryId]);
  const summaryFor = (item: AttentionItem) => {
    const key = item.detail.sessionKey;
    return { summary: key ? summaries[key] : undefined, summaryAwaited: Boolean(online && key && summaryAwaited(summaries[key], askedSummaries.has(key))) };
  };

  const onRefresh = useCallback(() => {
    if (!latest.current.online) return;
    askAgain(latest.current.polled);
    setStaleSummaries(latest.current.summaries);
    setRefreshSignal((n) => n + 1);
    void refreshSessions?.();
    refresh();
    void questionsRef.current?.refresh();
  }, [askAgain, refresh, refreshSessions]);

  const triage = useMemo<Triage>(
    () => ({ composer, laterMenu, expanded: expandedStore, readSummary, register, hintKey: focus.hintKey, hints: focus.keyboard, undo }),
    [composer, laterMenu, expandedStore, readSummary, register, focus.hintKey, focus.keyboard, undo],
  );
  const showNew = () => {
    if (held.size === 0) return;
    setRevealed(new Set([...revealed, ...held]));
    setShown((n) => n + 1);
    // Of all that is new only a question takes the large place: its agent stands still until it is answered
    if (questionItems.some(({ key }) => held.has(key))) setNewQuestions((n) => n + 1);
    announce(held.size === 1 ? 'Showing 1 new item.' : `Showing ${held.size} new items.`);
  };

  const steer = useCallback((agentId: string) => {
    const target = askBox.targets.find((one) => one.agentId === agentId);
    if (!target) return;
    askBox.pick(target.sessionKey);
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>('[data-ask-input]')?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the box is a new object each time, and these two are not
  }, [askBox.targets, askBox.pick]);
  const canSteer = useCallback((agentId: string) => askBox.targets.some((one) => one.agentId === agentId), [askBox.targets]);
  const lastActive = useCallback((agent: IdleAgent) => {
    const key = agent.open.type === 'session' ? agent.open.key : undefined;
    const at = sessionActivityMs(sessions.find((session) => getSessionKey(session) === key));
    if (!at) return 'Idle';
    const age = timeAgo(at, now);
    return age === 'now' ? 'Last active just now' : `Last active ${age} ago`;
  }, [sessions, now]);

  // ─── The day ──────────────────────────────────────────────────────────────
  const dayRuns = useMemo(() => ({ ...cronRuns, status: cronRuns.dayStatus }), [cronRuns]);
  const today = useToday({
    active, compact, now, tasks, crons, sources, sessions, agentStatus, busyState, board, summaries, askedSummaries,
    cronRuns: dayRuns, agentNames, replies, connected: lostSince === null, offline: !online, refreshSignal, summarize: !compact, questions: openQuestions,
    sourcesReady: boardSources.proposals.state !== 'loading' && (boardSources.approvals?.state !== 'loading' || !connected)
      && boardSources.asks?.state !== 'loading' && laterList.status.state !== 'loading',
    held: pointed,
  });

  // ─── Going places ─────────────────────────────────────────────────────────
  const [sinceOpen, setSinceOpen] = useState(false);
  const jumpTo = (next: AttentionSegment) => {
    const root = rootRef.current;
    if (!root) return;
    const behavior = scrollBehavior();
    if (next === 'now') {
      root.scrollTo?.({ top: 0, behavior });
      document.getElementById('attention-headline')?.focus({ preventScroll: true });
      return;
    }
    const target = document.getElementById(next === 'slots' ? 'attention-slots-title' : 'attention-completed');
    if (!target || !root.contains(target)) return;
    target.scrollIntoView?.({ block: 'start', behavior });
    target.focus({ preventScroll: true });
  };
  const jumpRef = useRef(jumpTo);
  useEffect(() => { jumpRef.current = jumpTo; });
  const seenJump = useRef(jumpNonce);
  useEffect(() => {
    if (!active || seenJump.current === jumpNonce) return;
    seenJump.current = jumpNonce;
    // The palette's Go to Today is about the day's chats too
    if (segment === 'today') today.show('earlier');
    jumpRef.current(segment);
  }, [active, jumpNonce, segment, today]);

  const jumpToClause = (clause: SinceClause) => {
    const find = () => {
      const hits = [...rootRef.current?.querySelectorAll<HTMLElement>('[data-jump]') ?? []]
        .filter((el) => (el.dataset.jump ?? '').split(' ').some((id) => clause.ids.includes(id)));
      if (hits.length === 0) {
        announce('Those rows are no longer on the Desk.');
        return;
      }
      hits[0].scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
      for (const el of hits) {
        el.classList.add('desk-hit');
        window.setTimeout(() => el.classList.remove('desk-hit'), HIT_MS);
      }
      announce(`${clause.text}: ${hits.length === 1 ? '1 row' : `${hits.length} rows`}.`);
    };
    if (clause.lane !== 'done') {
      find();
      return;
    }
    setSinceOpen(true);
    today.setAllDone(true);
    requestAnimationFrame(find);
  };

  const [keysOpen, setKeysOpen] = useState(false);
  useBoardKeys({
    active,
    rootRef,
    handlers: {
      move: (delta) => {
        const root = rootRef.current;
        const items = root ? navItems(root) : [];
        if (!root || items.length === 0) return;
        const index = items.indexOf(focusedItem() ?? items[0]);
        const next = focusedItem() ? items[Math.min(items.length - 1, Math.max(0, index + delta))] : delta === 1 ? items[0] : items[items.length - 1];
        if (next.dataset.navKey && focusNavItem(root, next.dataset.navKey)) next.scrollIntoView?.({ block: 'nearest' });
      },
      command: (command: ItemCommand) => {
        const item = focusedItem();
        const key = item?.dataset.navKey;
        // What has just come under the keys has not been read yet. Looking at it is always allowed
        if (DECIDES.has(command) && isFresh(item)) return false;
        return key ? registry.current.get(key)?.(command) ?? false : false;
      },
      pickOption: (index, focusedKey) => {
        if (!questions) return false;
        // The question in focus, else the one that stands large
        const prompt = openQuestions.find(({ id }) => questionNavKey(id) === (focusedKey ?? lead));
        const card = prompt && findNavItem(rootRef.current, questionNavKey(prompt.id));
        if (!prompt || !card || card.hasAttribute('data-question-collapsed') || questions.state.submitting[prompt.id] || questions.canResolve === false || !connected || isFresh(card)) return false;
        const step = Math.min(questions.state.steps[prompt.id] ?? 0, prompt.questions.length - 1);
        const question = prompt.questions[step];
        const option = question.options[index];
        if (!option) return index === question.options.length && focusOwnAnswer(card);
        const value = optionValue(option);
        questions.toggleOption(prompt.id, question.questionId, value, true);
        if (!question.multiSelect && step < prompt.questions.length - 1) questions.setStep(prompt.id, step + 1);
        return true;
      },
      undo: () => undo(),
      showNew,
      focusAsk: () => rootRef.current?.querySelector<HTMLElement>('[data-ask-input]')?.focus(),
      toggleHelp: () => setKeysOpen((open) => !open),
      escape: () => {
        if (!chat) return false;
        closeChat();
        return true;
      },
      switchTo: (next) => jumpTo(next),
      usedKeyboard: focus.usedKeyboard,
    },
  });

  // ─── The counts of the top bar ────────────────────────────────────────────
  // What stands behind "2 new" waits as well: the numbers are the same as on every other view
  const waitingCount = plugins.length + flags.length + questionItems.filter(waits).length
    + listed.filter((item) => item.section === 'decide' && item.kind !== 'ask' && waits(item)).length
    + decisionOrder.items.filter((item) => item.kind === 'ask' && !isHidden(item) && waits(item) && !board.answered.has(item.key)).length;
  const failingNow = failingItems(failingOrder.items).filter((item) => !isHidden(item) && waits(item));
  const failingCount = failingNow.length;
  // What the numbers count goes along with them, for the list that a press on one opens
  const things = JSON.stringify(fleetThings(failingNow, slotsBoard));
  const states = Object.values(boardSources).map((status) => status?.state);
  const known = states.includes('loading') ? 'loading' : states.includes('error') || native.failed ? 'failed' : undefined;
  const fleet = [Math.max(board.counts.agents, slotsBoard.agentCount + slotsBoard.idle.length), slotsBoard.slotCount, waitingCount, failingCount, known ?? ''].join(':');
  // Opened while the line is down, the Desk has read next to nothing of its own: the last counts stand
  const [everConnected, setEverConnected] = useState(connected);
  if (connected && !everConnected) setEverConnected(true);
  useEffect(() => {
    if (!active || !native.ready || !everConnected) return;
    const [total, running, waits, failed, how] = fleet.split(':');
    publishBoardFleet({ total: Number(total), running: Number(running), waiting: Number(waits), failed: Number(failed), ...(how ? { known: how as 'loading' | 'failed' } : {}) }, JSON.parse(things) as FleetThings);
  }, [active, fleet, things, native.ready, everConnected]);
  useEffect(() => (active ? () => publishBoardFleet(null) : undefined), [active]);
  const aside = useMemo(() => asideOf(parked.map(({ item }) => item)), [parked]);
  useEffect(() => { if (active) publishSignals({ aside }); }, [active, aside]);

  // ─── Since you looked ─────────────────────────────────────────────────────
  const questionsInList = askBox.replyTo;
  const since = useMemo(() => {
    if (compact || (settling && !look.sourcesReady) || sinceDone) return null;
    const cameSince = (at: number) => lastLook !== null && at > lastLook && at <= now + 60_000;
    const waits = board.lanes.waiting.filter((item) => !held.has(item.key) && !isHidden(item)
      && (!yieldsToPrompt(item, promptSessionKeys) || questionsInList.has(item.detail.sessionKey ?? '')));
    const covered = new Set(waits.flatMap((item) => (yieldsToPrompt(item, promptSessionKeys) && cameSince(item.updatedAt) ? [item.detail.sessionKey] : [])));
    // One clause per room, as when the question was judged from the room's words
    const asked = openQuestions.filter((prompt) => {
      if (!cameSince(prompt.createdAtMs) || held.has(questionNavKey(prompt.id)) || (prompt.sessionKey && covered.has(prompt.sessionKey))) return false;
      covered.add(prompt.sessionKey);
      return true;
    }).map(questionItem);
    return composeSinceLine({
      lastLook, now, lookStart,
      waiting: [...asked, ...waits],
      failing: board.lanes.failing.filter((item) => !held.has(item.key) && !isHidden(item)),
      done: brief.finished,
      tasks: kanbanEnabled ? tasks : [],
      nameOf,
    });
  }, [compact, settling, look.sourcesReady, sinceDone, board, held, isHidden, promptSessionKeys, questionsInList, lastLook, now, lookStart, openQuestions, brief.finished, kanbanEnabled, tasks, nameOf]);
  // Back from being away, the day's sentence does not flash up before what changed is known
  const holdsSentence = look.away && !sinceDone && (settling || !approvalsSettled || !asksSettled);

  // ─── The rows ─────────────────────────────────────────────────────────────
  // Groups that are open or pointed at stay groups, however few are left in them
  const [groupsCell] = useState(() => createCommittedCell<readonly string[]>([]));
  const standingGroups = new Set(groupsCell.read().filter((key) => pointed || expandedStore.has(key)));
  const listedRows = deskRows({ questions: shownQuestions, plugins, flags, decide, failing, pendingOf, first, standing: standingGroups });
  // What was decided keeps its line when its item leaves the lists before it is through, and when it failed
  const [placesCell] = useState(() => createCommittedCell<readonly string[]>([]));
  const rows = withLoose(listedRows, looseRows(listedRows, deferred.pending(), deferred.failures()), placesCell.read());
  useLayoutEffect(() => {
    groupsCell.commit(rows.flatMap((row) => (row.type === 'group' ? [row.key] : [])));
    placesCell.commit(rows.map(({ key }) => key));
  });

  const allLive = connected && online && sourcesAllLive(boardSources) && native.ready && !native.failed && !summariesFailed;
  const working = slotsBoard.groups.flatMap(({ agentId, name }) => (agentId ? [name] : []));
  const statusOf = useCallback((sessionKey: string) => {
    const status = isCronSessionKey(sessionKey) || isCronRunSessionKey(sessionKey) ? undefined : agentStatus[sessionKey];
    return status && isGranularLive(status) ? status : undefined;
  }, [agentStatus]);

  const props: DeskBoardProps = {
    // What was set aside or marked as seen leaves the list without a word once it is known
    active, now, rows, lead, epoch: `${decideEpoch}:${shown}:${laterList.status.state === 'loading'}:${seenStatus.state === 'loading'}`,
    pointed: compact || settling ? null : column, focused: compact ? null : focused, area,
    chat, closeChat, answerQuestion, skipQuestion,
    questionsHeld: !connected,
    errorOf: deferred.errorOf, clearError,
    jumpOf: (prompt) => {
      // The question judged from this chat's words has its row on the first question of the chat
      const chatAsk = askBox.replyTo.get(prompt.sessionKey ?? '') === prompt.id
        ? board.lanes.waiting.find((item) => yieldsToPrompt(item, promptSessionKeys) && item.detail.sessionKey === prompt.sessionKey) : undefined;
      return [`asks:${prompt.id}`, ...(chatAsk ? [`${chatAsk.source}:${chatAsk.sourceId}`] : [])].join(' ');
    },
    viewOf, laterFor, swipeFor, summaryFor, toggle, toggleKey, revealKeys, pendingOf,
    answered: board.answered,
    isOpen: expandedStore.has,
    approveAll: (fold) => (fold.items.filter(free).every((item) => actionsFor(item, kanbanEnabled).primary === foldAction(fold))
      && !(fold.kind === 'approval' && !connected) && fold.items.some(free) ? () => approveAll(fold) : undefined),
    failingLive: failing.filter(free), markAllSeen, markSeen,
    clear: allLive && rows.length === 0 && standing === 0 && arrivals.length === 0,
    // Every row is a line about what was answered, or a question whose answer is still being read
    settled: allLive && rows.length > 0 && rows.every((row) => (row.type === 'said' && row.entry.status !== 'unsent') || row.type === 'failed' || (row.type === 'item' && board.answered.has(row.key))),
    working,
    arrivals: held.size, showNew,
    replies: active && replyMarkers?.size ? { prompts: promptSessionKeys, decisions: otherDecisions, answered: board.answered } : null,
    parked, bringBack, seenFailing,
    finished: finished.filter((item) => !today.done.some((row) => (item.source === 'tasks' && row.taskId === item.sourceId) || (item.source === 'crons' && row.cronId === item.sourceId))),
    seenFinished: brief.seen.finished,
    sinceOpen, setSinceOpen,
    markFinishedSeen: (items) => {
      setSinceDone(true);
      markSeenKeys(items.flatMap(seenNames));
    },
    handled: deferred.handled(),
    today, crons, cronsKnown: polled.crons.state === 'live' || crons.length > 0, cronsOff: polled.crons.state === 'off',
    sources: boardSources,
    offline: !online, lostSince,
    notes: {
      sources: boardSources, cronRuns: cronRuns.status, later: laterList.status, seen: seenStatus, summariesFailed, pluginsFailed: native.failed,
      sentenceError: compact ? undefined : today.sentence.error, agentsError: connected ? agentsError : null, agentsReadAt: sessionsUpdatedAt,
      offline: !online, lostSince, now, onRetry: onRefresh,
    },
    head: {
      now,
      sentence: holdsSentence && today.sentence.loading ? { ...today.sentence, loading: false } : today.sentence,
      since, onSince: jumpToClause, onSinceDone: () => setSinceDone(true),
      hidden: sentenceHidden,
      onHide: (hidden) => {
        setSentenceHidden(hidden);
        writeSentenceHidden(hidden);
      },
      asOf: checkedAt(brief, now), reading: waiting && online, offline: !online, onRefresh, keysOpen, onKeys: () => setKeysOpen((open) => !open),
    },
    slots: { board: slotsBoard, unknown: (sessionsLoading && !outage) || Boolean(agentsError), statusOf, onSteer: steer, canSteer, lastActive },
    askBox: {
      active, target: askBox.target, targets: askBox.targets, onSelectTarget: askBox.pick, ownerMissing: askBox.ownerMissing,
      questionChanged: askBox.questionChanged, privateDraft: askBox.privateDraft, questionBusy: askBox.questionBusy, onRouteQuestion: askBox.route,
      replying: askBox.replying, secret: askBox.secret, draft: askBox.draft, onDraftChange: askBox.setDraft, readDraft: askBox.readDraft,
      loading: sessionsLoading && connected,
      main: lead === undefined && waitingCount === 0 && failingCount === 0 && allLive,
    },
    keysOpen, closeKeys: () => setKeysOpen(false),
    announcement, rootRef, usedPointer: focus.usedPointer,
  };

  return (
    <TriageProvider value={triage}>
      <DeskEnvProvider value={env}>{compact ? <PhoneBoard {...props} /> : <DeskBoard {...props} />}</DeskEnvProvider>
    </TriageProvider>
  );
}, (prev, next) => sameProps(prev, next) && ((!prev.active && !next.active) || prev.sessionCtx === next.sessionCtx));
