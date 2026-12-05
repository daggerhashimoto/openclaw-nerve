/**
 * The Attention view: one board ordered by light. At the desk it is one page: a heading that is
 * the count of what is failing, what waits on the operator and who is working; the day in one
 * paragraph; the facade (one row of hourly cells per agent, with what it is doing now); then
 * Failing, Waiting on you (the top decision on the warm Start here plate, the rest as rows that
 * open in place), Working and Earlier today in the work column, Done today and Since you looked
 * in the rail, and the Ask box docked at the bottom of the work column. Phones keep two tabs on
 * the same board: Now (the facade's last hours, Failing, Waiting on you, Since you looked) and
 * Today (TodayView, the day digest).
 *
 * It reads the polled sources, the session context, cron run history and the gateway's exec
 * approvals. The only writes are the operator's own item actions (useAttentionActions); after
 * one succeeds the sources are re-read, and the item moves or leaves through the normal brief.
 *
 * Prompts (the Ask box and Reply on items) send into sessions and show replies in place
 * (useInlineReplies). They never refresh the sources or touch the Chat view's session.
 *
 * Actions apply at once and send when their undo window closes (deferredActions): the item
 * turns into a one-line receipt in its own place, focus moves to the next item, and the request
 * goes out after the window, or at once when the page is hidden. A sent item stays out of sight
 * until its source has answered again; what was handled is listed at the bottom of Now.
 *
 * Triage by keyboard (useBoardKeys) moves over Failing, Waiting on you and the agents' lines on the
 * facade, in that order. Items that arrive mid-look wait behind a "2 new · Show" pill (arrivals), and only
 * one note or reply field is open at a time (triage). Today stays mounted once shown.
 *
 * Order is frozen per epoch (useStableOrder). An epoch starts once per activation or Refresh,
 * and only after every enabled source has answered since then, so a cold load ranks the real
 * data and a reopen does not baseline on the answers left over from the last look. Approvals
 * are pinned first; the Start here plate keeps its item for the epoch while it is still there.
 *
 * The phone's Now | Today choice is remembered per browser (attentionSegment); at the desk a jump
 * to either half scrolls to it instead.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronRight } from 'lucide-react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { getSessionAgentId, getTopLevelAgentSessions, isCronRunSessionKey, isCronSessionKey, isPlaceholderIdentityName, isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';
import { useAgentHues } from '@/lib/agentColors';
import { isGranularLive, isSessionLive } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import { getSessionKey } from '@/types';
import { readLastLook, writeLastLook } from './attentionStorage';
import { FIRST_RUN_WINDOW_MS } from './buildAttention';
import { answeringAsks, askChatKeys, buildBoard, chatKeysToday, type AnsweredAsk } from './buildBoard';
import { publishBoardFleet } from './boardFleet';
import { checkedAt as checkedAtOf, failingItems, formatClock, headlineFor, kindWord, NOT_CONNECTED, reasonFor } from './briefCopy';
import { StartHerePlate } from './AttentionCard';
import { AttentionRow } from './AttentionRow';
import { agentNavKey } from './itemCommands';
import { placeArrivals } from './arrivals';
import { batchReceiptText, receiptText, useDeferredActions, type ActionSender, type PendingAction } from './deferredActions';
import { laterKeyOf, laterReceipt, laterRequest, postLater, type LaterChoice } from './later';
import { useLater } from './useLater';
import { useSeen } from './useSeen';
import { LaterGroup, type LaterControl } from './LaterMenu';
import { FoldRow } from './FoldRow';
import { commandInSight } from './approvalCommand';
import { foldAction, foldRows, type Fold } from './folds';
import { AWAY_MS, composeSinceLine, type SinceClause } from './sinceLine';
import type { SwipeConfig } from './SwipeRow';
import { HandledList, ReceiptLine } from './Receipts';
import { ShortcutsPanel } from './ShortcutsPanel';
import { createComposer, findNavItem, focusNavItem, TriageProvider, type CommandHandler, type ItemCommand, type Triage } from './triage';
import { KeyHint } from './KeyHint';
import { useBoardKeys } from './useBoardKeys';
import { Clocked, DotRow } from './textBits';
import { AskBox, type AskTarget, type ReplyConfig } from './AttentionReply';
import { TEXT_BUTTON, variantClass } from './actionStyles';
import type { ItemView } from './itemPresentation';
import { useAttentionSources } from './useAttentionSources';
import { useStableOrder, type StableOrder } from './useStableOrder';
import { ACTION_COPY, actionsFor, postAction, type ActionId, type AttentionActionsConfig } from './useAttentionActions';
import { useInlineReplies, type InlineReply } from './useInlineReplies';
import { useAttentionSummaries } from './useAttentionSummaries';
import { summaryAwaited } from './summaryShimmer';
import { useAttentionJump, useAttentionSegment, type AttentionSegment } from './attentionSegment';
import { Facade, type LiveWork } from './facade/Facade';
import { buildFacade, HOUR_MS, type FacadeCell, type FacadeRow } from './facade/buildFacade';
import { useAgentActivity } from './facade/useAgentActivity';
import { useExecApprovals } from './execApprovals';
import { TodayView, type TodayParts } from './today/TodayView';
import type { TodaySection } from './today/todaySections';
import { startOfWorkingDay } from './today/buildDay';
import { dayHeading } from './today/dayHeading';
import { useCronRuns } from './today/useCronRuns';
import type { AttentionItem, AttentionSource, AttentionSources, OpenTarget, SourceStatus } from './types';

type Polled = 'tasks' | 'proposals' | 'crons';
type PolledStatuses = Record<Polled, SourceStatus>;

const POLLED: Polled[] = ['tasks', 'proposals', 'crons'];
const TICK_MS = 30_000;
const LOADING: SourceStatus = { state: 'loading' };
const SESSIONS_LIVE: SourceStatus = { state: 'live' };
/** A socket-fed source during a known outage; the outage notice already speaks for it. */
const DISCONNECTED: SourceStatus = { state: 'error', error: NOT_CONNECTED };
const RANKED = 'Ranked: approvals first, then deadlines, priority and age';
/** The main actions a swipe may take; never Reject, Deny, Stop or Pause. */
const SWIPE_ACTIONS = new Set<ActionId>(['approve', 'approve-proposal', 'allow-once', 'retry', 'run-cron']);
/** How long rows a facade cell jumped to hold their highlight. */
const HIT_MS = 1_600;
/** The summaries route answers this many keys per request: the shown items, the chats a question can come from, then today's other chats. */
const MAX_SUMMARY_KEYS = 50;
/** Chats are asked again when their activity moves past a minute, not on every update. */
const ACTIVITY_STEP_MS = 60_000;

const SOURCE_NAMES: Record<AttentionSource, string> = {
  tasks: 'Tasks',
  proposals: 'Proposals',
  crons: 'Crons',
  sessions: 'Sessions',
  approvals: 'Approvals',
  asks: 'Chats',
};

type SectionId = 'failing' | 'decide' | 'agents' | 'finished';

/** How a row is shown: Mark seen and where, history (dark panes), keys, Later and swipe. */
interface RowOptions {
  seen?: boolean;
  placement?: 'row' | 'detail';
  history?: boolean;
  nav?: boolean;
  later?: boolean;
  swipe?: boolean;
}

/** Which sources feed each section, for its loading and error notes. */
const SECTION_SOURCES: Record<SectionId, AttentionSource[]> = {
  failing: ['tasks', 'crons', 'sessions'],
  decide: ['tasks', 'proposals', 'approvals', 'asks'],
  agents: ['sessions'],
  finished: ['tasks', 'crons'],
};

/**
 * Waiting for answers after an activation or Refresh. `baseline` holds the status objects seen
 * when it was armed; the sources hook makes a new object per response, so a source has answered
 * once its status is a different object. A null baseline (first mount) accepts any answer.
 */
interface Gate {
  armed: boolean;
  baseline: PolledStatuses | null;
  /**
   * The epoch was taken before the gateway delivered sessions (the socket was not connected
   * yet). One more epoch is taken when they arrive; nothing reads as New until then.
   */
  awaitSessions: boolean;
}

const OPEN_GATE: Gate = { armed: false, baseline: null, awaitSessions: false };
const OPEN_GATE_AWAITING_SESSIONS: Gate = { armed: false, baseline: null, awaitSessions: true };

/** What the view has seen of the gateway link; `lostAt` is set once a connection is lost or fails. */
interface Link {
  seen: 'none' | 'attempted' | 'connected';
  lostAt: number | null;
}

function hasAnswered(status: SourceStatus, before: SourceStatus | undefined): boolean {
  if (status.state === 'off') return true;
  if (status.state === 'loading') return false;
  return status !== before;
}

/**
 * The source has answered since `at`. A sent item stays out of sight until then, so it does not
 * flash back before the refresh drops it, and an action that changed nothing shows it again.
 */
function answeredSince(status: SourceStatus, at: number): boolean {
  if (status.state === 'loading') return false;
  if (status.state !== 'live') return true;
  return (status.checkedAt ?? 0) > at;
}

/** The board's item keys inside `selector`, in board order. */
function navKeysIn(root: HTMLElement | null, selector: string): string[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(`${selector} [data-nav-key]`)].map((el) => el.dataset.navKey ?? '');
}

/** Repeated words are told again: a trailing no-break space makes the region's text change. */
function nextAnnouncement(previous: string, text: string): string {
  return previous === text ? `${text}\u00a0` : text;
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

function statusOf(sources: AttentionSources, source: AttentionSource): SourceStatus {
  return (source === 'approvals' ? sources.approvals : source === 'asks' ? sources.asks : sources[source]) ?? { state: 'off' };
}

/**
 * The plate's item for the epoch: the first decision when the epoch starts, kept while it is
 * still waiting, so a decision that arrives mid-look never swaps the warm button under the
 * pointer. When the plate's item leaves (or waits in its undo window), the next decision takes
 * it; `prefer` gives it back to an item whose action was undone.
 */
function usePlateKey(keys: string[], epoch: number | string, prefer: string | null): string | undefined {
  const [state, setState] = useState<{ epoch: number | string; key: string | undefined }>(() => ({ epoch, key: keys[0] }));
  let current = state;
  if (prefer !== null && state.key !== prefer && keys.includes(prefer)) {
    current = { epoch, key: prefer };
  } else if (state.epoch !== epoch || state.key === undefined || !keys.includes(state.key)) {
    current = { epoch, key: keys[0] };
  }
  if (current.epoch !== state.epoch || current.key !== state.key) setState(current);
  return current.key;
}

export interface AttentionViewProps {
  /** The view is on screen; sources poll only while it is. */
  active: boolean;
  /** Phone layout: one column of rows. */
  compact: boolean;
  kanbanEnabled: boolean;
  onOpen: (target: OpenTarget) => void;
}

export function AttentionView({ active, compact, kanbanEnabled, onOpen }: AttentionViewProps) {
  const { tasks, proposals, crons, sources: polled, refresh } = useAttentionSources({ active, kanbanEnabled });
  const { sessions, sessionsLoading, agentStatus, streamedTokens, busyState } = useSessionContext();
  const gateway = useGateway();
  const { connectionState } = gateway;
  const connected = connectionState === 'connected';
  const [segment, setSegment] = useAttentionSegment();
  const jumpNonce = useAttentionJump();
  // The desk shows both halves on one board; phones show one tab at a time.
  const desk = !compact;
  const showToday = !desk && segment === 'today';
  const [refreshSignal, setRefreshSignal] = useState(0);

  const [prevActive, setPrevActive] = useState(active);
  const [gate, setGate] = useState<Gate>(() => ({ armed: active, baseline: null, awaitSessions: false }));
  const [epoch, setEpoch] = useState(0);
  // Read when a look begins (the page load, or the tab coming back from a long absence): hopping to
  // a source and back must not reset "since you looked".
  const [lastLook, setLastLook] = useState(() => readLastLook());
  // When this look began, for Since you looked: being away is judged once, not as the clock runs.
  const [lookStart, setLookStart] = useState(() => Date.now());
  // Back from being away: the since-you-looked line will take the day slot once the board answers.
  const awayAtOpen = lastLook !== null && lookStart - lastLook > AWAY_MS;
  // The window cron run history is read for; fixed for the page session so a tick does not re-read it.
  const [runWindow] = useState(() => lastLook ?? Date.now() - FIRST_RUN_WINDOW_MS);
  const [tick, setTick] = useState(() => Date.now());
  const [link, setLink] = useState<Link>(() => ({ seen: connected ? 'connected' : 'none', lostAt: null }));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [sinceOpen, setSinceOpen] = useState(false);

  // Activation and the answer gate are derived during render, as useStableOrder does, so no
  // render ever shows a reopened brief baselined on the previous look's answers.
  let currentGate = gate;
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) {
      currentGate = { armed: true, baseline: polled, awaitSessions: false };
    }
  }
  // Sessions never finish loading without a gateway; do not hold the polled sources on them.
  const sessionsAnswered = !sessionsLoading || !connected;
  const answered = (source: Polled) => hasAnswered(polled[source], currentGate.baseline?.[source]);
  let currentEpoch = epoch;
  if (currentGate.armed && POLLED.every(answered) && sessionsAnswered) {
    currentGate = sessionsLoading ? OPEN_GATE_AWAITING_SESSIONS : OPEN_GATE;
    currentEpoch = epoch + 1;
  } else if (currentGate.awaitSessions && !sessionsLoading) {
    currentGate = OPEN_GATE;
    currentEpoch = epoch + 1;
  }
  if (currentGate !== gate) setGate(currentGate);
  if (currentEpoch !== epoch) setEpoch(currentEpoch);
  const waiting = currentGate.armed;
  const hideNew = waiting || currentGate.awaitSessions;
  const baseline = currentGate.baseline;

  // Last look: written when the view goes away or the page is hidden while it is open. A tab kept
  // open that comes back after more than AWAY_MS hidden starts a new look, as a page load would.
  const newLook = useRef<() => void>(() => {});
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt.current = Date.now();
        writeLastLook(hiddenAt.current);
        return;
      }
      const away = hiddenAt.current === null ? 0 : Date.now() - hiddenAt.current;
      hiddenAt.current = null;
      if (away > AWAY_MS) newLook.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      writeLastLook(Date.now());
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [active]);

  // The socket starts disconnected and then connecting on every page load; only a connection
  // that was lost, or an attempt that failed, counts as not connected.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- records when the link was lost; keeps the first time across reconnect attempts
    setLink((prev) => {
      if (connectionState === 'connected') {
        return prev.seen === 'connected' && prev.lostAt === null ? prev : { seen: 'connected', lostAt: null };
      }
      if (connectionState === 'connecting' && prev.seen === 'none') return { seen: 'attempted', lostAt: null };
      const failed = prev.seen === 'connected' || (prev.seen === 'attempted' && connectionState === 'disconnected');
      return failed && prev.lostAt === null ? { ...prev, lostAt: Date.now() } : prev;
    });
  }, [connectionState]);

  const approvals = useExecApprovals({ active, connected, signal: refreshSignal });
  // One run history for both tabs: since the last look for Now, since the working day began
  // (04:00, so a late night still shows the day it belongs to) for Today and the facade.
  const dayStart = startOfWorkingDay(tick);
  const cronRuns = useCronRuns({ active, crons, cronsStatus: polled.crons, dayStart: Math.min(runWindow, dayStart) });
  // The facade's hours, asked every two minutes while the board is on screen.
  const activity = useAgentActivity({ active, dayStart });
  // Later lives on the server, so a Later set on the phone also holds at the desk; so do the
  // items marked seen.
  const laterList = useLater({ active, signal: refreshSignal });
  const { seen, mark: markSeenKeys } = useSeen({ active, signal: refreshSignal });

  // While waiting, a source that has not answered since the gate was armed reads as loading,
  // so its old data is shown as stale and the brief can never read as clear.
  const outage = !connected && link.lostAt !== null;
  const effectiveSources = useMemo<AttentionSources>(() => {
    const pick = (source: Polled) => (
      !waiting || hasAnswered(polled[source], baseline?.[source]) ? polled[source] : LOADING
    );
    return {
      tasks: pick('tasks'),
      proposals: pick('proposals'),
      crons: pick('crons'),
      sessions: sessionsLoading ? LOADING : outage ? DISCONNECTED : SESSIONS_LIVE,
      approvals: approvals.status.state === 'off' ? approvals.status : outage ? DISCONNECTED : approvals.status,
    };
  }, [polled, waiting, baseline, sessionsLoading, outage, approvals.status]);

  // Ages stay current with the tick and with the newest answer; ranking is frozen per epoch anyway.
  const now = Math.max(tick, ...POLLED.map((source) => polled[source].checkedAt ?? 0));

  // Owners: agent ids, named by their main session's identity when it has one.
  const agentNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const session of sessions) {
      const key = getSessionKey(session);
      if (!key || !isTopLevelAgentSessionKey(key)) continue;
      const id = getSessionAgentId(key);
      if (id && session.identityName && !isPlaceholderIdentityName(session.identityName)) {
        names.set(id, session.identityName.trim());
      }
    }
    return names;
  }, [sessions]);

  // Summaries, and the ask judged with each, for every chat an agent's question can come from
  // (the board's waiting signal, three days back or parked with Later), every chat active today
  // (Today's rows) and the items shown open on Now, in one request.
  const replyStore = useInlineReplies();
  const chatKeys = useMemo(() => chatKeysToday(sessions, now), [sessions, now]);
  const askKeys = useMemo(() => askChatKeys(sessions, now, laterList.entries), [sessions, now, laterList.entries]);
  const [itemSummaryId, setItemSummaryId] = useState('');
  const summaryKeys = useMemo(() => {
    const items = itemSummaryId ? itemSummaryId.split('\n').map((entry) => entry.slice(0, entry.lastIndexOf('@'))) : [];
    // The chats an ask can come from first, newest first, so a long day never leaves one unread.
    return [...new Set([...items, ...askKeys, ...chatKeys])].slice(0, MAX_SUMMARY_KEYS);
  }, [itemSummaryId, askKeys, chatKeys]);
  const repliesEnded = useSyncExternalStore(
    replyStore.subscribe,
    () => summaryKeys.map((key) => replyStore.get(key)?.endedAt ?? '').join('|'),
  );
  const chatsSignal = useMemo(() => {
    const byKey = new Map(sessions.map((session) => [getSessionKey(session), session] as const));
    return chatKeys.map((key) => {
      const session = byKey.get(key);
      const at = Math.max(session?.updatedAt ?? 0, session?.lastActivityAt ?? 0);
      return `${key}:${Math.floor(at / ACTIVITY_STEP_MS)}:${session && isSessionLive(session, busyState, agentStatus) ? 1 : 0}`;
    }).join('|');
  }, [chatKeys, sessions, busyState, agentStatus]);
  const summaries = useAttentionSummaries({
    active,
    sessionKeys: summaryKeys,
    signal: `${currentEpoch}|${refreshSignal}|${itemSummaryId}|${repliesEnded}|${chatsSignal}`,
  });
  // Replies sent from items, as [session key, send id]: read as one string, so the board rebuilds
  // when one is sent or dismissed, not on every word of it. A reply that failed answered nothing:
  // its question waits again, with the error under it.
  const itemSendsId = useSyncExternalStore(replyStore.subscribe, () => JSON.stringify(replyStore.keys().flatMap((key) => {
    const reply = replyStore.get(key);
    return reply?.origin === 'item' && reply.status !== 'error' ? [[key, reply.id]] : [];
  })));
  const itemSends = useMemo(() => JSON.parse(itemSendsId) as Array<[string, string]>, [itemSendsId]);
  const [answering, setAnswering] = useState<ReadonlyMap<string, AnsweredAsk>>(() => new Map());
  // What was asked for, so a placeholder only ever waits on a summary that is coming.
  const askedSummaries = useMemo(() => new Set(summaryKeys), [summaryKeys]);

  // On activation and Refresh the answers kept from the last look do not judge the asks: they
  // read as loading until the summaries have answered again.
  const [summariesPrevActive, setSummariesPrevActive] = useState(active);
  const [staleSummaries, setStaleSummaries] = useState<typeof summaries | null>(null);
  let stale = staleSummaries;
  if (active !== summariesPrevActive) {
    setSummariesPrevActive(active);
    stale = active ? summaries : null;
    setStaleSummaries(stale);
  } else if (stale !== null && summaries !== stale) {
    stale = null;
    setStaleSummaries(null);
  }
  const summariesStale = stale !== null && summaries === stale;

  const board = useMemo(() => buildBoard({
    now,
    lastLook,
    seen,
    tasks,
    proposals,
    crons,
    cronRuns: cronRuns.runs,
    approvals: approvals.approvals,
    sessions,
    agentStatus,
    busyState,
    sources: effectiveSources,
    summaries,
    summariesStale,
    summariesAsked: askedSummaries,
    agentNames,
    later: laterList.entries,
    answering,
  }), [now, lastLook, seen, tasks, proposals, crons, cronRuns.runs, approvals.approvals, sessions, agentStatus, busyState, effectiveSources, summaries, summariesStale, askedSummaries, agentNames, laterList.entries, answering]);
  // A question answered from its plate or row stays there with the reply under it, on the desk
  // and on a phone's Now, until the reply is dismissed; the board does not count it as waiting.
  const nextAnswering = answeringAsks(answering, itemSends, board.brief.decide);
  if (nextAnswering !== answering) setAnswering(nextAnswering);
  const brief = board.brief;
  const boardSources = brief.sources;

  // Approvals hold an agent, so they stay first even when they arrive mid-epoch. Their first
  // answer lands just after the polled sources on a cold load; it joins the baseline (no New,
  // and the plate may still move to it) instead of reading as an arrival.
  const approvalsSettled = approvals.status.state !== 'loading' || !connected;
  // Chat asks land once their summaries do, after the polled sources; like approvals, their
  // first answer in an epoch joins the baseline instead of waiting behind the pill. A later
  // pending summary does not reopen it, so the order holds for the rest of the epoch.
  const [asksSettledIn, setAsksSettledIn] = useState<number | null>(null);
  if (boardSources.asks?.state !== 'loading' && asksSettledIn !== currentEpoch) setAsksSettledIn(currentEpoch);
  const asksSettled = asksSettledIn === currentEpoch || boardSources.asks?.state !== 'loading';
  const approvalItems = useMemo(() => brief.decide.filter((item) => item.kind === 'approval'), [brief]);
  const otherDecisions = useMemo(() => brief.decide.filter((item) => item.kind !== 'approval'), [brief]);
  const decideEpoch = `${currentEpoch}:${approvalsSettled ? 'settled' : 'loading'}:${asksSettled ? 'settled' : 'loading'}`;
  const approvalOrder = useStableOrder(approvalItems, decideEpoch);
  const decisionOrder = useStableOrder(otherDecisions, `${currentEpoch}:${asksSettled ? 'settled' : 'loading'}`);
  const decideNew = useMemo(() => new Set([...approvalOrder.newKeys, ...decisionOrder.newKeys]), [approvalOrder, decisionOrder]);
  const blocked = useStableOrder(brief.blocked, currentEpoch);
  const finished = useStableOrder(brief.finished, currentEpoch);

  // Deferred sends. The sender always uses the current socket.
  const rpc = gateway.rpc;
  const putLater = laterList.put;
  const sendAction = useCallback<ActionSender>(
    async (item, action, note, { keepalive, later }) => {
      // Later is stored by Nerve itself; the item moves to the Later group as soon as it lands.
      if (action === 'later') {
        if (!later) throw new Error('No Later time');
        putLater(await postLater(later, keepalive));
        return;
      }
      return postAction(item, action, note, rpc, { keepalive });
    },
    [rpc, putLater],
  );
  const deferred = useDeferredActions(sendAction);
  useSyncExternalStore(deferred.subscribe, deferred.version);
  const pendingOf = (item: AttentionItem) => deferred.pendingOf(item.key);

  const statusFor = (source: AttentionSource): SourceStatus => (
    source === 'approvals' ? approvals.status
      : source === 'sessions' ? SESSIONS_LIVE
        : source === 'asks' ? boardSources.asks ?? SESSIONS_LIVE
          : polled[source]
  );
  // Sent items stay out of sight until their source answers again. A sent Later is not hidden:
  // the board has already moved it to the Later group, and Bring back must show it at once.
  const isHidden = (item: AttentionItem) => {
    const sent = deferred.sentOf(item.key);
    return Boolean(sent) && sent!.action !== 'later' && !answeredSince(statusFor(item.source), sent!.at);
  };

  // New arrivals wait behind the pill until shown, except in a section with nothing else in it.
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const holding = !hideNew;
  const heldOf = (items: AttentionItem[], newKeys: ReadonlySet<string>) => (
    holding ? items.filter((item) => newKeys.has(item.key) && !revealed.has(item.key) && !isHidden(item)).map((item) => item.key) : []
  );
  const settledCount = (items: AttentionItem[], newKeys: ReadonlySet<string>) => items.filter((item) => (
    !(newKeys.has(item.key) && !revealed.has(item.key)) && !isHidden(item) && !pendingOf(item)
  )).length;
  const failingStable = failingItems(blocked.items);
  const decideStable = [...approvalOrder.items, ...decisionOrder.items];
  let heldFailing = heldOf(failingStable, blocked.newKeys);
  let heldDecide = heldOf(decideStable, decideNew);
  // The agent's next question in a chat the operator is replying to shows at once: the reply is under it.
  const replyingIn = new Set(itemSends.map(([key]) => key));
  const nextQuestions = decideStable
    .filter((item) => item.kind === 'ask' && replyingIn.has(item.detail.sessionKey ?? '') && heldDecide.includes(item.key))
    .map((item) => item.key);
  const autoReveal = [
    ...(heldFailing.length > 0 && settledCount(failingStable, blocked.newKeys) === 0 ? heldFailing : []),
    ...(heldDecide.length > 0 && settledCount(decideStable, decideNew) === 0 ? heldDecide : nextQuestions),
  ];
  if (autoReveal.length > 0) {
    const next = new Set([...revealed, ...autoReveal]);
    setRevealed(next);
    heldFailing = heldFailing.filter((key) => !next.has(key));
    heldDecide = heldDecide.filter((key) => !next.has(key));
  }
  const held = new Set([...heldFailing, ...heldDecide]);
  const heldCount = held.size;

  const visible = (items: AttentionItem[]) => items.filter((item) => !isHidden(item));
  // While the epoch still waits for its answers nothing is held, and the frozen order stands.
  const place = (stable: AttentionItem[], ranked: AttentionItem[], newKeys: ReadonlySet<string>) => (
    holding ? placeArrivals(stable, ranked, newKeys, held) : stable
  );
  const decide = visible([
    ...place(approvalOrder.items, approvalItems, approvalOrder.newKeys),
    ...place(decisionOrder.items, otherDecisions, decisionOrder.newKeys),
  ]);
  const failing = visible(failingItems(place(blocked.items, brief.blocked, blocked.newKeys)));
  const finishedItems = visible(finished.items);
  const actionable = (items: AttentionItem[]) => items.filter((item) => !pendingOf(item));
  const [preferPlate, setPreferPlate] = useState<string | null>(null);
  // A question the operator has answered no longer waits, so it never takes the plate.
  const plateKey = usePlateKey(actionable(decide).filter((item) => !board.answered.has(item.key)).map((item) => item.key), decideEpoch, preferPlate);

  const agents = board.agents;
  const working = board.counts.working;

  // The box talks to the agent Chat opens by default: the first top-level agent, main first.
  const mainSession = useMemo(() => getTopLevelAgentSessions(sessions)[0], [sessions]);
  const mainKey = mainSession ? getSessionKey(mainSession) : '';
  const mainId = mainKey ? getSessionAgentId(mainKey) : null;
  // 'Agent' is the session context's placeholder name until the server names the main agent.
  const identityName = mainSession?.identityName?.trim();
  const mainName = identityName && !isPlaceholderIdentityName(identityName) ? identityName : undefined;

  const ownerKey = useMemo(() => {
    const ids = new Set<string>();
    for (const list of [brief.decide, brief.blocked, brief.progress, brief.finished, brief.seen.blocked, brief.seen.finished]) {
      for (const item of list) if (item.ownerId) ids.add(item.ownerId);
    }
    for (const line of agents) if (line.agentId) ids.add(line.agentId);
    if (mainId) ids.add(mainId);
    return [...ids].sort().join('|');
  }, [brief, agents, mainId]);
  const ownerIds = useMemo(() => (ownerKey ? ownerKey.split('|') : []), [ownerKey]);
  const { hueFor } = useAgentHues(ownerIds);

  const viewOf = (item: AttentionItem, newKeys?: ReadonlySet<string>): ItemView => {
    // Template text is not a name: an owner without a real identity is shown by its agent id.
    const knownName = item.ownerId ? agentNames.get(item.ownerId) : undefined;
    const ownerName = item.ownerId
      ? (knownName && !isPlaceholderIdentityName(knownName) ? knownName : item.ownerId)
      : undefined;
    return {
      reason: reasonFor(item, now),
      ownerName,
      hue: item.ownerId ? hueFor(item.ownerId) : undefined,
      // Nothing is "New" until the epoch has a real baseline.
      isNew: !hideNew && Boolean(newKeys?.has(item.key)),
    };
  };

  // The one polite live region: what an action did and what is next, a reply that came in.
  const [announcement, setAnnouncement] = useState('');
  const announce = useCallback((text: string) => setAnnouncement((prev) => nextAnnouncement(prev, text)), []);

  // Focus moves after the render that changed the board: to an item by key, else a heading.
  const rootRef = useRef<HTMLDivElement>(null);
  // The commands each item on the board answers (keys, and a phone row's swipe), by item key.
  const registry = useRef(new Map<string, CommandHandler>());
  const register = useCallback((key: string, handler: CommandHandler) => {
    registry.current.set(key, handler);
    return () => {
      if (registry.current.get(key) === handler) registry.current.delete(key);
    };
  }, []);
  // `leaving`: the item that is going; the one after it (in the last render's order) takes focus.
  const focusRequest = useRef<{ key?: string; leaving?: string; fallback: string[] } | null>(null);
  const renderedWork = useRef<string[]>([]);
  const lastNav = useRef<{ key: string; index: number } | null>(null);
  // Items whose action was taken from the plate: their receipt sits above it, and Undo gives it back.
  const [plateCommitted, setPlateCommitted] = useState<ReadonlySet<string>>(() => new Set());
  const dropPlateCommit = useCallback((key: string) => {
    setPlateCommitted((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  // After a send the sources are fetched again without a new epoch, so the rest of the board
  // keeps its order and only the acted-on item moves or leaves. An answered approval goes at once.
  const reloadApprovals = approvals.reload;
  const forgetApproval = approvals.forget;
  useEffect(() => {
    deferred.setEvents({
      onSent: (entry, items) => {
        dropPlateCommit(entry.key);
        // A Later is in the Later list already; nothing at the source changed.
        if (entry.action === 'later') return;
        const answered = items.filter((item) => item.kind === 'approval');
        for (const item of answered) forgetApproval(item.sourceId);
        if (answered.length > 0) reloadApprovals();
        if (answered.length < items.length) refresh();
      },
      onFailed: (entry, error) => {
        dropPlateCommit(entry.key);
        announce(`${error.replace(/^(Could not [^:]+):/, `$1 ‘${entry.item.title}’:`)}`);
        // The source may have moved on (a task sent back with a newer result refuses an approval of the old one)
        if (entry.action !== 'later') refresh();
      },
    });
  }, [deferred, forgetApproval, reloadApprovals, refresh, announce, dropPlateCommit]);

  // Board order for the keys: Failing, then Waiting on you, then the Agents strip.
  const workItems = [...actionable(failing), ...actionable(decide)];

  // Since you looked gives way to the day paragraph once the operator acts.
  const [sinceDone, setSinceDone] = useState(false);

  // An action entered its undo window: focus goes to the next item and the region says so.
  // `spoken` is what the region says it did, when that is not "Approved ‘title’".
  const commitNow = (item: AttentionItem, action: ActionId, said?: string) => {
    const spoken = said ?? receiptText(action, item.title);
    const root = rootRef.current;
    const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-nav-key]') : null;
    setSinceDone(true);
    if (plateKey === item.key) setPlateCommitted((prev) => new Set([...prev, item.key]));
    // An earlier Undo's claim on the plate ends with the next action.
    setPreferPlate(null);
    // An agent line stays when its run is stopped; focus stays on it.
    if (current && current.dataset.navKey !== item.key && current.dataset.navKey?.startsWith('agent:')) {
      focusRequest.current = { key: current.dataset.navKey, fallback: [] };
      announce(`${spoken}. Undo with u.`);
      return;
    }
    const keys = navKeysIn(root, '[data-nav-group="work"]');
    const index = keys.indexOf(item.key);
    const nextKey = index >= 0 ? keys.slice(index + 1)[0] : undefined;
    const section = item.section === 'blocked' ? 'attention-failing' : 'attention-decide';
    focusRequest.current = { key: nextKey, fallback: [section, 'attention-headline'] };
    // A group's items wait in its entry, so they are not left either.
    const left = workItems.filter((other) => other.key !== item.key && deferred.pendingOf(other.key)?.key !== item.key);
    const next = nextKey ? left.find((other) => other.key === nextKey) : left[0];
    const rest = next
      ? `${left.length} left, next: ${kindWord(next)}, ${next.title}.`
      : 'Nothing else waiting.';
    announce(`${spoken}. ${rest}`);
  };

  // Later: parked through the same undo window, then kept on the server.
  const [laterOpenKey, setLaterOpenKey] = useState<string | null>(null);
  const parkLater = (item: AttentionItem, choice: LaterChoice) => {
    // The board's clock (at most a tick behind) is close enough for an hour or an evening.
    const request = laterRequest(laterKeyOf(item), choice, now, board.stampOf(item));
    const receipt = laterReceipt(request, now);
    if (!deferred.commit(item, 'later', undefined, { later: request, receipt })) return;
    commitNow(item, 'later', `${receipt}: ‘${item.title}’`);
  };
  const laterFor = (item: AttentionItem): LaterControl => ({
    open: laterOpenKey === item.key,
    setOpen: (open) => setLaterOpenKey(open ? item.key : null),
    choose: (choice) => parkLater(item, choice),
    now,
  });
  /** Brings a parked item back by its board key; Later keeps it under its own key. */
  const bringBack = (key: string) => {
    const parked = board.later.find((entry) => entry.item.key === key);
    // Its entry wakes at the click; the board's clock moves there too, or it would hold the item
    // in Later until the next tick.
    setTick(laterList.bringBack(parked?.entry.key ?? key));
    // An item parked before this look is not in its baseline, so it would arrive as new and wait
    // behind the pill; the operator asked for it, so it shows at once.
    setRevealed((prev) => new Set([...prev, key]));
    focusRequest.current = { key, fallback: ['attention-decide', 'attention-headline'] };
    if (parked) announce(`‘${parked.item.title}’ is back.`);
  };

  // A fold's Approve all: one entry, one receipt, every item sent when the window closes.
  const approveAll = (fold: Fold, who: string) => {
    const action = foldAction(fold);
    const members = fold.items.filter((item) => !pendingOf(item));
    if (members.length === 0) return;
    const receipt = batchReceiptText(action, members.length, who);
    const group: AttentionItem = { ...members[0], key: fold.key, title: `${members.length} from ${who}` };
    if (!deferred.commit(group, action, undefined, { batch: { members, who }, receipt })) return;
    commitNow(group, action, receipt);
  };

  // Phones: swipe right for the row's main action, left for Later in an hour. Never a reject,
  // deny, stop or pause: only these main actions, and an agent's question opens its Reply.
  const swipeFor = (item: AttentionItem): SwipeConfig | undefined => {
    if (!compact) return undefined;
    const runPrimary = () => { registry.current.get(item.key)?.('primary'); };
    const { primary } = actionsFor(item, kanbanEnabled);
    // Allow waits for the whole command: until the row shows it, the swipe opens the row.
    const commandHidden = !commandInSight(item);
    const right = item.kind === 'ask'
      ? { label: 'Reply', run: runPrimary }
      : primary && SWIPE_ACTIONS.has(primary)
        ? { label: commandHidden && !expanded.has(item.key) ? 'Show command' : ACTION_COPY[primary].label, run: runPrimary }
        : null;
    return { right, left: { label: 'Later in 1 hour', run: () => parkLater(item, 'hour') } };
  };
  // Not memoized: every item re-renders with the board anyway, and the handlers read the latest board.
  const actions: AttentionActionsConfig = {
    kanbanEnabled,
    rpc: gateway.rpc,
    connected,
    deferred,
    onCommit: commitNow,
    onDone: (item) => {
      if (item.kind === 'approval') reloadApprovals();
      else refresh();
    },
  };

  // Today's rows stay in place during the window (their button gives way to Undo), so its
  // actions only say what happened; focus stays where it is.
  const todayActions: AttentionActionsConfig = {
    ...actions,
    onCommit: (item, action) => announce(`${receiptText(action, item.title)}. Undo with u.`),
  };

  const connecting = connectionState === 'connecting' || connectionState === 'reconnecting';
  const nameOfSession = useCallback((key: string) => {
    const id = getSessionAgentId(key);
    const name = id ? agentNames.get(id) : undefined;
    return name && !isPlaceholderIdentityName(name) ? name : id ?? undefined;
  }, [agentNames]);
  const replies = useMemo<ReplyConfig>(
    () => ({
      store: replyStore,
      connected,
      connecting,
      nameOf: nameOfSession,
    }),
    [replyStore, connected, connecting, nameOfSession],
  );
  const askTarget: AskTarget | null = mainKey
    ? { sessionKey: mainKey, name: mainName, hue: mainId ? hueFor(mainId) : undefined }
    : null;

  // "Kim replied": a reply that finishes is told once, wherever it was asked from.
  const replyNames = useRef({ nameOf: nameOfSession, mainKey, mainName });
  useEffect(() => {
    replyNames.current = { nameOf: nameOfSession, mainKey, mainName };
  });
  useEffect(() => {
    const statuses = new Map<string, InlineReply['status']>();
    return replyStore.subscribe(() => {
      const keys = replyStore.keys();
      for (const key of [...statuses.keys()]) if (!keys.includes(key)) statuses.delete(key);
      for (const key of keys) {
        const status = replyStore.get(key)?.status;
        const before = statuses.get(key);
        if (!status || status === before) continue;
        statuses.set(key, status);
        if (before === 'working' && status === 'done') {
          const names = replyNames.current;
          const name = key === names.mainKey ? names.mainName : names.nameOf(key);
          announce(`${name ?? 'The agent'} replied`);
        }
      }
    });
  }, [replyStore, announce]);

  const markSeen = useCallback((items: AttentionItem[]) => {
    markSeenKeys(items.map((item) => item.key));
  }, [markSeenKeys]);

  const toggleKey = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const toggle = useCallback((item: AttentionItem) => toggleKey(item.key), [toggleKey]);
  // Opens rows without closing any already open: a fold's a shows every command before Allow all.
  const revealKeys = useCallback((keys: readonly string[]) => {
    setExpanded((prev) => (keys.every((key) => prev.has(key)) ? prev : new Set([...prev, ...keys])));
  }, []);

  const onRefresh = () => {
    setGate({ armed: true, baseline: polled, awaitSessions: false });
    setStaleSummaries(summaries);
    setRefreshSignal((n) => n + 1);
    refresh();
  };

  // A new look: the last look written when the page was hidden becomes the one Since you looked
  // reads from, away is judged afresh, and the board waits for new answers as it does on Refresh.
  useEffect(() => {
    newLook.current = () => {
      setLastLook(readLastLook());
      setLookStart(Date.now());
      setSinceDone(false);
      onRefresh();
    };
  });

  const checkedAt = checkedAtOf(brief, now);
  const checkedClock = formatClock(checkedAt);
  const allClear = brief.allClear && !waiting && connected;
  const disconnectedSince = connected ? null : link.lostAt;

  const plate = allClear ? undefined : decide.find((item) => item.key === plateKey && !board.answered.has(item.key));
  const rows = decide.filter((item) => item !== plate);
  const answeredRows = decide.filter((item) => board.answered.has(item.key));
  const seenFailing = failingItems(brief.seen.blocked);

  // Mark seen is immediate; focus goes on to the next item as with an action.
  const markSeenItem = useCallback((item: AttentionItem) => markSeen([item]), [markSeen]);
  const markOneSeen = (item: AttentionItem) => {
    focusRequest.current = { leaving: item.key, fallback: ['attention-failing', 'attention-headline'] };
    markSeen([item]);
  };

  // The plate's and every open row's session join the summaries request, and ask again when
  // the item's event changes. Read in this render, asked from the next.
  const summaryEntries: string[] = [];
  for (const item of [plate, ...[...failing, ...rows, ...finishedItems, ...brief.seen.finished, ...seenFailing].filter((entry) => expanded.has(entry.key))]) {
    if (item?.detail.sessionKey) summaryEntries.push(`${item.detail.sessionKey}@${item.updatedAt}`);
  }
  const nextItemSummaryId = [...new Set(summaryEntries)].slice(0, MAX_SUMMARY_KEYS).join('\n');
  if (nextItemSummaryId !== itemSummaryId) setItemSummaryId(nextItemSummaryId);
  const summaryOf = (item: AttentionItem) => (item.detail.sessionKey ? summaries[item.detail.sessionKey] : undefined);
  const summaryAwaitedOf = (item: AttentionItem) => (
    item.detail.sessionKey ? summaryAwaited(summaries[item.detail.sessionKey], askedSummaries.has(item.detail.sessionKey)) : false
  );

  // Keyboard: which item the keys act on, and whether its keycaps show.
  const [navKey, setNavKey] = useState<string | null>(null);
  const [keyboardMode, setKeyboardMode] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const hintKey = keyboardMode && !compact ? navKey : null;
  const [composer] = useState(() => createComposer((key) => { focusNavItem(document, key); }));

  const undo = (key?: string) => {
    const entry: PendingAction | null = deferred.undo(key);
    if (!entry) {
      if (key === undefined) announce('Nothing to undo.');
      return;
    }
    if (plateCommitted.has(entry.key)) {
      dropPlateCommit(entry.key);
      setPreferPlate(entry.key);
    }
    if (entry.action === 'request-changes' && entry.note) composer.setDraft(entry.key, 'note', entry.note);
    const line = agents.find((candidate) => candidate.stopItem?.key === entry.key);
    focusRequest.current = { key: line ? agentNavKey(line) : entry.key, fallback: [] };
    announce(`Undone. ‘${entry.item.title}’ is back.`);
  };

  const triage: Triage = { composer, register, hintKey, undo };

  const showNew = () => {
    if (heldCount === 0) return;
    setRevealed((prev) => new Set([...prev, ...held]));
    announce(heldCount === 1 ? 'Showing 1 new item.' : `Showing ${heldCount} new items.`);
  };

  // Jumps at the desk: Now is the top of the board, Today is Earlier today (opened) or Done.
  const [todayOpen, setTodayOpen] = useState<{ section: TodaySection; n: number } | undefined>(undefined);
  const openToday = (section: TodaySection) => setTodayOpen((prev) => ({ section, n: (prev?.n ?? 0) + 1 }));
  // Where a jump looks for rows: at the desk the whole board, on a phone only the half it is in,
  // since the other half stays mounted but hidden.
  const jumpScope = (half: AttentionSegment): HTMLElement | null => (
    desk ? rootRef.current : rootRef.current?.querySelector<HTMLElement>(`[data-testid="attention-${half}-pane"]`) ?? null
  );
  const jumpTo = (next: AttentionSegment) => {
    const root = rootRef.current;
    if (!root) return;
    if (next === 'now') {
      root.scrollTo?.({ top: 0, behavior: 'smooth' });
      document.getElementById('attention-headline')?.focus({ preventScroll: true });
      return;
    }
    openToday('earlier');
    requestAnimationFrame(() => {
      const target = document.getElementById('today-earlier') ?? document.getElementById('today-done');
      target?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    });
  };
  // The palette's "Go to Today" jumps from outside the view; the desk scrolls once it shows.
  const jumpRef = useRef({ jumpTo, desk });
  useEffect(() => {
    jumpRef.current = { jumpTo, desk };
  });
  const seenJump = useRef(jumpNonce);
  useEffect(() => {
    if (!active || seenJump.current === jumpNonce) return;
    seenJump.current = jumpNonce;
    if (jumpRef.current.desk) jumpRef.current.jumpTo(segment);
  }, [active, jumpNonce, segment]);

  // A facade cell jumps to that agent's rows from that hour and holds them lit for a moment
  // (Earlier today opens first when they are folded in it). A chat row knows only when it last
  // moved, so when nothing on the board dates from that hour the cell shows all of the agent's
  // rows instead. The Unassigned row's cells go to the items with no agent.
  const onCell = (row: FacadeRow, cell: FacadeCell) => {
    if (!rootRef.current) return;
    const lit = cell.failing + cell.waiting > 0;
    const first = facade.hours[0] === cell.hour;
    // A live cell stands for the agent's working chats, which only Today lists, so on a phone the
    // jump goes to Today first.
    const toToday = !desk && cell.state === 'live';
    const mine = () => {
      const scope = jumpScope(toToday ? 'today' : 'now');
      if (!scope) return [];
      return row.agentId
        ? [...scope.querySelectorAll<HTMLElement>('[data-agent]')].filter((el) => el.dataset.agent === row.agentId)
        : [...scope.querySelectorAll<HTMLElement>('[data-nav-group="work"] [data-nav-key]')].filter((el) => !el.dataset.agent);
    };
    const inHour = (els: HTMLElement[]) => els.filter((el) => {
      if (cell.state === 'live') return el.dataset.lane === 'working';
      const at = Number(el.dataset.at);
      // Items that arose before the first hour shown sit in its cell.
      return at < cell.at + HOUR_MS && (at >= cell.at || (lit && first));
    });
    const clock = formatClock(cell.at);
    const show = (hits: HTMLElement[], exact: boolean) => {
      hits[0].scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      for (const el of hits) {
        el.classList.add('facade-hit');
        window.setTimeout(() => el.classList.remove('facade-hit'), HIT_MS);
      }
      const rows = hits.length === 1 ? '1 row' : `${hits.length} rows`;
      announce(exact ? `${rows} from ${row.name} at ${clock}.` : `Nothing from ${row.name} at ${clock} is on the board; showing ${rows} from ${row.name}.`);
    };
    const settle = (last: boolean) => {
      const all = mine();
      const hits = inHour(all);
      if (hits.length > 0) show(hits, true);
      else if (last && all.length > 0) show(all, false);
      else if (last) announce(`Nothing from ${row.name} is on the board.`);
      return hits.length > 0;
    };
    const find = () => {
      if (settle(false)) return;
      // On a phone the working chats are listed in Chats today, so a closed section opens; at the
      // desk they are in Working, and an agent's other rows fold into Earlier today.
      openToday(toToday ? 'chats' : 'earlier');
      requestAnimationFrame(() => { settle(true); });
    };
    // Rows in the half that is hidden cannot be scrolled to: look once Today shows.
    if (toToday) {
      setSegment('today');
      requestAnimationFrame(find);
    } else {
      find();
    }
  };

  useBoardKeys({
    active,
    nowShown: !showToday,
    rootRef,
    handlers: {
      move: (delta) => {
        const root = rootRef.current;
        if (!root) return;
        // Board order: Failing and Waiting on you, then the agents' lines on the facade.
        const all = [...root.querySelectorAll<HTMLElement>('[data-nav-key]')];
        const work = all.filter((el) => el.closest('[data-nav-group="work"]'));
        const items = [...work, ...all.filter((el) => !work.includes(el))];
        if (items.length === 0) return;
        const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-nav-key]') : null;
        const index = current ? items.indexOf(current) : -1;
        const next = index === -1
          ? (delta === 1 ? items[0] : items[items.length - 1])
          : items[Math.min(items.length - 1, Math.max(0, index + delta))];
        const key = next.dataset.navKey;
        if (key && focusNavItem(root, key)) {
          next.scrollIntoView?.({ block: 'nearest' });
        }
      },
      command: (command: ItemCommand) => {
        const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-nav-key]') : null;
        const key = current?.dataset.navKey;
        if (!key) return false;
        return registry.current.get(key)?.(command) ?? false;
      },
      undo: () => undo(),
      showNew,
      focusAsk: () => rootRef.current?.querySelector<HTMLElement>('[data-ask-input]')?.focus(),
      toggleHelp: () => setHelpOpen((value) => !value),
      closeHelp: () => {
        if (!helpOpen) return false;
        setHelpOpen(false);
        return true;
      },
      switchTo: (next) => {
        if (desk) jumpTo(next);
        else setSegment(next);
      },
      usedKeyboard: () => setKeyboardMode(true),
    },
  });

  // Apply a focus move once the board has rendered it; when the focused item left on its own
  // (a refresh dropped it), the item now in its place takes focus.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const before = renderedWork.current;
    renderedWork.current = navKeysIn(root, '[data-nav-group="work"]');
    const request = focusRequest.current;
    if (request) {
      focusRequest.current = null;
      if (request.key && focusNavItem(root, request.key)) return;
      if (request.leaving) {
        const after = before.slice(before.indexOf(request.leaving) + 1);
        const next = after.find((key) => renderedWork.current.includes(key));
        if (next && focusNavItem(root, next)) return;
      }
      for (const id of request.fallback) {
        const el = document.getElementById(id);
        if (el && root.contains(el)) {
          el.focus();
          if (document.activeElement === el) return;
        }
      }
      return;
    }
    const last = lastNav.current;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (last && lost && !findNavItem(root, last.key)) {
      const items = [...root.querySelectorAll<HTMLElement>('[data-nav-group="work"] [data-nav-key]')];
      const next = items[Math.min(last.index, items.length - 1)];
      lastNav.current = null;
      if (next?.dataset.navKey) focusNavItem(root, next.dataset.navKey);
    }
  });

  // Which item has focus, for the keys and the keycap hints; cleared when focus leaves the board.
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const root = rootRef.current;
      const target = event.target instanceof Element ? event.target : null;
      if (!root || !target || !root.contains(target)) {
        lastNav.current = null;
        setNavKey(null);
        return;
      }
      const item = target.closest<HTMLElement>('[data-nav-key]');
      const key = item?.dataset.navKey ?? null;
      setNavKey(key);
      if (item && key) {
        const work = [...root.querySelectorAll<HTMLElement>('[data-nav-group="work"] [data-nav-key]')];
        lastNav.current = { key, index: Math.max(0, work.indexOf(item)) };
      } else {
        lastNav.current = null;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  // Today mounts on its first showing and then stays, so its open rows and drafts survive a
  // switch; each half keeps its own scroll place in the shared scroller.
  const [todayMounted, setTodayMounted] = useState(showToday);
  if (showToday && !todayMounted) setTodayMounted(true);
  const scrollBySegment = useRef<Record<AttentionSegment, number>>({ now: 0, today: 0 });
  const segmentRef = useRef(segment);
  useLayoutEffect(() => {
    if (segmentRef.current === segment) return;
    segmentRef.current = segment;
    const root = rootRef.current;
    if (root) root.scrollTop = scrollBySegment.current[segment];
  }, [segment]);

  const receiptFor = (entry: PendingAction, className?: string) => (
    <ReceiptLine key={`receipt:${entry.key}`} entry={entry} compact={compact} onUndo={undo} hints={keyboardMode && !compact} className={className} />
  );

  const renderRow = (
    item: AttentionItem,
    order: StableOrder | { newKeys: ReadonlySet<string> } | undefined,
    // `seen`: per-row Mark seen; on board items it also moves focus on. `later` and `swipe`:
    // Waiting and Failing rows only.
    options: RowOptions = {},
  ) => {
    const entry = options.nav ? pendingOf(item) : undefined;
    if (entry) return receiptFor(entry);
    return (
      <AttentionRow
        key={item.key}
        item={item}
        view={viewOf(item, order?.newKeys)}
        now={now}
        compact={compact}
        open={expanded.has(item.key)}
        onToggle={toggle}
        onOpen={onOpen}
        onMarkSeen={options.seen ? (options.nav ? markOneSeen : markSeenItem) : undefined}
        markSeenPlacement={options.placement}
        actions={actions}
        replies={replies}
        summary={expanded.has(item.key) ? summaryOf(item) : undefined}
        summaryAwaited={expanded.has(item.key) && summaryAwaitedOf(item)}
        history={options.history}
        answered={board.answered.has(item.key)}
        nav={options.nav}
        later={options.later && !board.answered.has(item.key) ? laterFor(item) : undefined}
        swipe={options.swipe && !board.answered.has(item.key) ? swipeFor(item) : undefined}
      />
    );
  };
  const renderRows = (
    items: AttentionItem[],
    order: StableOrder | { newKeys: ReadonlySet<string> } | undefined,
    options: RowOptions = {},
  ) => (
    <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
      {items.map((item) => renderRow(item, order, options))}
    </div>
  );

  // Waiting on you under the plate: three or more of one kind from one agent fold into one row.
  // An item already waiting in its own undo window keeps its own receipt in its place.
  const agentName = (agentId: string) => {
    const name = agentNames.get(agentId);
    return name && !isPlaceholderIdentityName(name) ? name : agentId;
  };
  const renderDecideRows = (items: AttentionItem[], order: { newKeys: ReadonlySet<string> }) => {
    const rowOptions: RowOptions = { nav: true, later: true, swipe: true };
    const canFold = (item: AttentionItem) => {
      const entry = pendingOf(item);
      return !entry || Boolean(entry.batch);
    };
    return (
      <div className={compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
        {foldRows(items, canFold).map((row) => {
          if (row.type === 'item') return renderRow(row.item, order, rowOptions);
          const { fold } = row;
          const batch = deferred.pendingOf(fold.key);
          if (batch) return receiptFor(batch);
          const who = agentName(fold.agentId);
          const action = foldAction(fold);
          const able = actionsFor(fold.items[0], kanbanEnabled).primary === action && !(fold.kind === 'approval' && !connected);
          return (
            <FoldRow
              key={fold.key}
              fold={fold}
              who={who}
              hue={hueFor(fold.agentId)}
              compact={compact}
              open={expanded.has(fold.key)}
              inSight={fold.items.every((item) => commandInSight(item) || expanded.has(item.key))}
              onToggle={() => toggleKey(fold.key)}
              onReveal={() => revealKeys(fold.items.filter((item) => !commandInSight(item)).map((item) => item.key))}
              onAll={able ? () => approveAll(fold, who) : undefined}
            >
              {fold.items.map((item) => renderRow(item, order, rowOptions))}
            </FoldRow>
          );
        })}
      </div>
    );
  };

  // Parked items, folded to their count at the end of Waiting on you (or of the all-clear block).
  const laterGroup = <LaterGroup items={board.later} now={now} compact={compact} onBringBack={bringBack} />;

  const notes = (section: SectionId) => (
    <SectionNotes
      sources={boardSources}
      relevant={SECTION_SOURCES[section]}
      compact={compact}
    />
  );

  const failingLive = actionable(failing);
  const failingSection = (failing.length > 0 || seenFailing.length > 0 || hasNotes(boardSources, 'failing')) && (
    <Section
      id="attention-failing"
      title="Failing"
      count={failingLive.length}
      compact={compact}
      aside={failingLive.length > 1 ? (
        <button type="button" onClick={() => { setSinceDone(true); markSeen(failingLive); }} className={cn(variantClass('text', compact), 'text-[0.8rem]')}>
          Mark all seen
        </button>
      ) : undefined}
    >
      {notes('failing')}
      {failing.length > 0 && (
        <div data-nav-group="work">
          {renderRows(failing, blocked, { seen: true, placement: compact ? 'detail' : 'row', nav: true, later: true, swipe: true })}
        </div>
      )}
      <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
    </Section>
  );

  // New arrivals wait behind a pill with a fixed slot in this header, so nothing moves when it shows.
  const pill = heldCount > 0 ? (
    <button
      type="button"
      data-testid="attention-new-pill"
      onClick={showNew}
      className={cn('shell-chip', compact && 'min-h-[2.933rem]!')}
    >
      <span className="font-mono tabular text-foreground">{heldCount}</span>
      {' new · Show'}
      <KeyHint show={keyboardMode && !compact} k="n" />
    </button>
  ) : null;

  // A receipt for the plate's item sits above the plate that moved on; the rest keep their place.
  const plateReceipts = rows.filter((item) => pendingOf(item) && plateCommitted.has(item.key));
  const rowItems = rows.filter((item) => !plateReceipts.includes(item));
  // A question being answered is in sight but not waiting.
  const decideLive = actionable(decide).filter((item) => !board.answered.has(item.key));
  const decideSection = (
    <Section
      id="attention-decide"
      title="Waiting on you"
      count={decideLive.length}
      countTitle={RANKED}
      compact={compact}
      aside={<span data-testid="attention-pill-slot" className="flex shrink-0 items-center">{pill}</span>}
    >
      {notes('decide')}
      <div data-nav-group="work" className="flex flex-col gap-2">
        {plateReceipts.length > 0 && (
          <div className="flex flex-col">
            {plateReceipts.map((item) => receiptFor(pendingOf(item)!))}
          </div>
        )}
        {plate && (
          <div className={compact ? 'px-3' : undefined}>
            <StartHerePlate
              key={plate.key}
              item={plate}
              view={viewOf(plate, decideNew)}
              compact={compact}
              onOpen={onOpen}
              actions={actions}
              replies={replies}
              summary={summaryOf(plate)}
              summaryAwaited={summaryAwaitedOf(plate)}
              later={laterFor(plate)}
            />
          </div>
        )}
        {rowItems.length > 0 && renderDecideRows(rowItems, { newKeys: decideNew })}
      </div>
      {decide.length === 0 && (
        <EmptyLine compact={compact} hidden={hasNotes(boardSources, 'decide')}>Nothing waits on you.</EmptyLine>
      )}
      {laterGroup}
    </Section>
  );

  // Lights out: nothing fails or waits. The facade goes dark and Send is the warm control again.
  const allClearBlock = (
    <section aria-label="Nothing needs you" className="flex flex-col gap-1 border-y border-border py-4">
      <p className={cn('m-0 text-[1rem] text-foreground', compact && 'px-4')}>
        <Clocked text={`Nothing needs you. Checked tasks, proposals, crons and chats at ${checkedClock}.`} />
      </p>
      {/* Failures marked seen stay visible as a collapsed count; they are not gone. */}
      <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
      {/* A question the operator answered stays in sight with the agent's reply until it is dismissed. */}
      {answeredRows.length > 0 && renderRows(answeredRows, undefined, { nav: true })}
      {/* Parked items are not gone either: they wait in Later. */}
      {laterGroup}
    </section>
  );

  const sinceClock = formatClock(brief.since);
  // At the desk Done today already lists today's finished tasks and recovered crons; Since you
  // looked keeps the rest (what finished before midnight), so nothing shows twice.
  const sinceSection = (done?: Pick<TodayParts, 'doneTaskIds' | 'doneCronIds'>) => {
    const listed = (item: AttentionItem) => Boolean(done) && (
      (item.source === 'tasks' && done!.doneTaskIds.has(item.sourceId))
      || (item.source === 'crons' && done!.doneCronIds.has(item.sourceId))
    );
    const items = finishedItems.filter((item) => !listed(item));
    const count = items.length;
    // Beside Done, an empty section would read "Nothing new" under a list of finished work.
    if (done && count === 0 && brief.seen.finished.length === 0 && !hasNotes(boardSources, 'finished')) return null;
    return (
      <section aria-labelledby="attention-since" className="flex min-w-0 flex-col gap-2">
        <div className={cn('flex flex-wrap items-center gap-x-3 border-b border-border', compact ? 'min-h-[2.933rem] px-4' : 'min-h-7')}>
          <h2 id="attention-since" title={`Since ${sinceClock}`} className="m-0 text-[0.867rem] font-semibold text-foreground">
            Since you looked
          </h2>
          {count > 0 ? (
            <button
              type="button"
              aria-expanded={sinceOpen}
              aria-controls="attention-since-list"
              onClick={() => setSinceOpen((value) => !value)}
              className={cn('inline-flex cursor-pointer items-center gap-1 text-[0.8rem] text-muted-foreground hover:text-foreground', compact && 'min-h-[2.933rem]')}
            >
              <span className="font-mono tabular text-foreground">{count}</span>
              {' finished'}
              <ChevronRight size={14} aria-hidden="true" className={cn('shrink-0 transition-transform duration-[120ms]', sinceOpen && 'rotate-90')} />
            </button>
          ) : (
            <span className="text-[0.8rem] text-muted-foreground">
              {hasNotes(boardSources, 'finished') ? '' : 'Nothing new'}
            </span>
          )}
          <span className="flex-1" />
          {count > 0 && (
            <button type="button" onClick={() => { setSinceDone(true); markSeen(items); }} className={cn(variantClass('text', compact), 'text-[0.8rem]')}>
              Mark all seen
            </button>
          )}
        </div>
        {notes('finished')}
        {sinceOpen && count > 0 && (
          <div id="attention-since-list">
            {renderRows(items, finished, { seen: true, placement: 'row', history: true })}
          </div>
        )}
        <SeenLine items={brief.seen.finished} compact={compact} render={(seenItems) => renderRows(seenItems, undefined, { history: true })} />
      </section>
    );
  };

  // The heading counts what still waits: an item in its undo window, or sent and not yet
  // re-read, is not counted. Arrivals behind the pill are, since they are real.
  const counted = (items: AttentionItem[]) => items.filter((item) => !pendingOf(item) && !isHidden(item));
  const counts = {
    failing: counted(board.lanes.failing).length,
    waiting: counted(board.lanes.waiting).length,
    working,
  };
  // Parked items close the heading quietly; they are never counted as waiting.
  const { parts, text: headlineText, lead: headlineLead } = headlineFor({ ...counts, later: board.later.length }, brief.allClear);
  // The top bar says what the heading says while the board is on screen.
  const fleet = active
    ? { total: board.counts.agents, running: counts.working, waiting: counts.waiting, failed: counts.failing }
    : null;
  const fleetId = fleet ? `${fleet.total}:${fleet.running}:${fleet.waiting}:${fleet.failed}` : '';
  useEffect(() => {
    if (!fleetId) return;
    const [total, running, waiting, failed] = fleetId.split(':').map(Number);
    publishBoardFleet({ total, running, waiting, failed });
  }, [fleetId]);
  useEffect(() => {
    if (!active) return;
    return () => publishBoardFleet(null);
  }, [active]);

  // What a working agent's lead session is doing now, for the facade's current hour and words: only
  // a session whose own status is live (a busy flag alone says nothing of thinking or a tool), and
  // never a cron session, which has no granular status (as in the agents column).
  const sessionTokens = useMemo(() => new Map(sessions.map((session) => {
    const key = getSessionKey(session);
    return [key, (session.totalTokens ?? 0) + (streamedTokens?.[key] ?? 0)] as const;
  })), [sessions, streamedTokens]);
  const liveOf = useCallback((sessionKey: string): LiveWork | null => {
    if (isCronSessionKey(sessionKey) || isCronRunSessionKey(sessionKey)) return null;
    const status = agentStatus[sessionKey];
    if (!status || !isGranularLive(status)) return null;
    return { status, tokens: sessionTokens.get(sessionKey) ?? 0 };
  }, [agentStatus, sessionTokens]);

  // The facade: what is still on the board lights its hour; an item in its undo window does not.
  const facade = buildFacade({
    now,
    dayStart,
    lastLook,
    activity,
    entries: board.entries.filter((entry) => !pendingOf(entry.item) && !isHidden(entry.item)),
    agents,
    counts,
    span: desk ? 'desk' : 'phone',
    agentNames,
  });
  const facadeEl = (
    <div className={cn(compact ? 'px-4 pb-4' : 'pb-6')}>
      <Facade facade={facade} now={now} compact={compact} hueFor={hueFor} liveOf={liveOf} onOpen={onOpen} actions={actions} onCell={onCell} />
      {agents.length === 0 && (
        <EmptyLine compact={false} hidden={hasNotes(boardSources, 'agents') || sessionsLoading}>No agents yet.</EmptyLine>
      )}
    </div>
  );

  // Since you looked, as one line: back after being away, what changed, each clause a jump to its
  // rows. It gives way to the day paragraph once the operator acts, marks all seen or says Done.
  const sinceLine = !hideNew && !sinceDone ? composeSinceLine({
    lastLook,
    now,
    lookStart,
    waiting: board.lanes.waiting,
    failing: board.lanes.failing,
    done: brief.finished,
    tasks,
    nameOf: agentName,
  }) : null;
  const jumpToClause = (clause: SinceClause) => {
    // The tasks that finished are rows of Done today; the rest, such as a recovered cron, are also
    // in Since you looked on Now, and a review or a failed task is on Now. On a phone the finished
    // tasks' half is Today.
    const toToday = !desk && clause.lane === 'done' && clause.ids.length > 0 && clause.ids.every((id) => id.startsWith('tasks:'));
    const find = () => {
      const scope = jumpScope(toToday ? 'today' : 'now');
      if (!scope) return;
      const hits = [...scope.querySelectorAll<HTMLElement>('[data-jump]')]
        .filter((el) => (el.dataset.jump ?? '').split(' ').some((id) => clause.ids.includes(id)));
      if (hits.length === 0) {
        announce('Those rows are no longer on the board.');
        return;
      }
      hits[0].scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      for (const el of hits) {
        el.classList.add('facade-hit');
        window.setTimeout(() => el.classList.remove('facade-hit'), HIT_MS);
      }
      announce(`${clause.text}: ${hits.length === 1 ? '1 row' : `${hits.length} rows`}.`);
    };
    if (clause.lane !== 'done') {
      find();
      return;
    }
    // What finished sits in Done and Since you looked; open them first, and show Today when that
    // is where the rows are.
    setSinceOpen(true);
    openToday('done');
    if (toToday) setSegment('today');
    requestAnimationFrame(find);
  };
  const sinceEl = sinceLine && (
    <p data-testid="attention-since-line" className={cn('m-0 max-w-[72ch] text-[1rem] leading-relaxed text-foreground [text-wrap:pretty]', compact && 'mt-2 text-[0.933rem]')}>
      <Clocked text={`${sinceLine.lead}: `} />
      {sinceLine.clauses.map((clause, index) => (
        <span key={clause.text}>
          {index > 0 && ', '}
          <button
            type="button"
            onClick={() => jumpToClause(clause)}
            className={cn(TEXT_BUTTON, 'text-[length:inherit] text-foreground', compact && 'inline min-h-0')}
          >
            {clause.text}
          </button>
        </span>
      ))}
      {'. '}
      <button
        type="button"
        onClick={() => setSinceDone(true)}
        className={cn(variantClass('text', compact), 'ml-1 text-[0.8rem]', compact && 'inline-flex items-center align-middle')}
      >
        Done
      </button>
    </p>
  );

  // Phones: Today shares the header row, its date in the place of Now's counts.
  const todayHeadlineEl = (
    <h1 className="m-0 min-w-0 flex-1 text-[1.2rem] font-semibold leading-tight text-foreground">
      {dayHeading(now)}
    </h1>
  );

  const headlineEl = (
    <h1
      id="attention-headline"
      data-testid="attention-headline"
      tabIndex={-1}
      aria-label={headlineText}
      className="m-0 min-w-0 flex-1 text-[1.2rem] font-semibold leading-tight text-foreground outline-none"
    >
      {/* Each count stays whole; the line breaks between counts, never inside one or beside a dot. */}
      {parts.length > 0 ? (
        <DotRow
          items={[
            ...(headlineLead ? [{ key: 'lead', node: headlineLead }] : []),
            ...parts.map((part) => ({
              key: part.word,
              node: (
                <span className={cn(part.tone === 'quiet' && 'font-normal text-muted-foreground')}>
                  <span className={cn('font-mono tabular', part.tone === 'error' ? 'text-destructive' : part.tone === 'operator' ? 'text-operator-text' : part.tone === 'live' ? 'text-live-text' : 'text-muted-foreground')}>
                    {part.n}
                  </span>
                  {` ${part.word}`}
                </span>
              ),
            })),
          ]}
        />
      ) : headlineLead ?? headlineText}
    </h1>
  );
  const handled = deferred.handled();
  const refreshButton = (
    <button type="button" onClick={onRefresh} className={cn('shell-chip shrink-0', compact && 'min-h-[2.933rem]!')}>
      Refresh
    </button>
  );
  // The shortcuts float over the board from the ? key, never pushing it down.
  const helpButton = !compact && (
    <span className="relative shrink-0">
      <button
        type="button"
        aria-label="Keyboard shortcuts"
        aria-expanded={helpOpen}
        onClick={() => setHelpOpen((value) => !value)}
        className="shell-chip shrink-0 px-1.5!"
      >
        <kbd className="cockpit-kbd">?</kbd>
      </button>
      {helpOpen && (
        <div className="absolute right-0 top-full z-30 mt-2 w-[34rem] max-w-[calc(100vw-4rem)]">
          <ShortcutsPanel compact={compact} onClose={() => setHelpOpen(false)} />
        </div>
      )}
    </span>
  );

  const askDock = (warm: boolean) => (
    // The Ask box docks at the bottom of the work column, like the chat composer.
    <div className="attention-grid pointer-events-none sticky bottom-0 z-20">
      <div className={cn('pointer-events-auto bg-card', compact ? 'px-3 pb-3 pt-2' : 'pb-4 pt-2')}>
        <AskBox
          config={replies}
          target={askTarget}
          loading={sessionsLoading && connected}
          compact={compact}
          onOpen={onOpen}
          warm={warm}
        />
      </div>
    </div>
  );
  const handledList = handled.length > 0 && <HandledList receipts={handled} compact={compact} />;
  const todayProps = {
    compact,
    now,
    tasks,
    crons,
    sources: effectiveSources,
    sessions,
    agentStatus,
    busyState,
    board,
    counts,
    summaries,
    askedSummaries,
    cronRuns,
    agentNames,
    replies,
    disconnectedSince,
    onOpen,
    onRefresh,
    refreshSignal,
    actions: todayActions,
    hideHeading: true,
    sourceNotes: false,
    openSignal: todayOpen,
  };

  // Back from being away while the board, its approvals or its agents' questions still load: the
  // since-you-looked line is about to take the day slot.
  const awayHold = awayAtOpen && !sinceDone && (hideNew || !approvalsSettled || !asksSettled);

  // One board by light at the desk: the day, the facade, then the work column and the rail.
  const deskBoard = (today: TodayParts) => (
    <>
      {/* The day slot keeps the paragraph's lines whether it is loading or being written, so the
          facade and the lanes below never move between loads: four at its measure, as two
          sentences of up to 45 words take three or four. The since-you-looked line takes only
          its own lines, and while the board, its approvals and its agents' questions still load
          for an operator back from being away (the line reads all three) the slot holds that
          line's usual two; when it gives way, on the operator's own action, the paragraph's four
          come back. A summary that answered with nothing gives them back. */}
      {(sinceEl || !today.noParagraph) && (
        <div
          data-testid="attention-day-slot"
          className={cn(
            'pb-5',
            !sinceEl && (awayHold ? 'min-h-[calc(2*1.625rem+1.25rem)]' : 'min-h-[calc(4*1.625rem+1.25rem)]'),
          )}
        >
          {/* Held for the since line, the slot shows no paragraph placeholder that would outgrow it. */}
          {sinceEl || (awayHold && today.paragraphLoading ? null : today.paragraph)}
        </div>
      )}
      {facadeEl}
      <div className="attention-grid flex-1 items-start pb-6">
        <div className="flex min-w-0 flex-col gap-7">
          {allClear ? allClearBlock : (
            <>
              {failingSection}
              {decideSection}
            </>
          )}
          {today.working}
          {today.earlier}
          {handledList}
        </div>
        <div className="attention-rail-column flex min-w-0 flex-col gap-7">
          {today.done}
          {sinceSection(today)}
        </div>
      </div>
      {askDock(!plate)}
    </>
  );

  return (
    <div className="nerve-room-plate isolate flex h-full min-h-0 flex-col">
      <div
        ref={rootRef}
        className="nerve-room attention-board min-h-0 flex-1 overflow-y-auto overscroll-contain"
        data-compact={compact}
        onScroll={(event) => {
          if (!desk) scrollBySegment.current[segment] = event.currentTarget.scrollTop;
        }}
        onPointerDown={() => {
          // A click elsewhere ends keyboard triage; focus moves made by the pointer are its own.
          lastNav.current = null;
          if (keyboardMode) setKeyboardMode(false);
        }}
      >
        <TriageProvider value={triage}>
          <div className={cn('mx-auto flex min-h-full w-full max-w-[1320px] flex-col', !compact && 'px-7')}>
            <header className={cn('flex flex-col gap-1', compact ? 'px-4 pb-3 pt-3' : 'pb-4 pt-4')}>
              {desk ? (
                // The desk: the counts in words, Refresh and the keys; no tabs, no clock.
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                  {headlineEl}
                  {refreshButton}
                  {helpButton}
                </div>
              ) : (
                // Phones: the tabs and Refresh on one row, the counts on their own line under them.
                <div className="flex min-w-0 flex-col items-stretch gap-y-2">
                  <div className="flex min-w-0 items-center gap-x-3">
                    <SegmentTabs segment={segment} onChange={setSegment} />
                    <span className="flex-1" />
                    {refreshButton}
                  </div>
                  {showToday ? todayHeadlineEl : headlineEl}
                </div>
              )}
              {/* A source that could not be read, said once for the whole board. */}
              <SourceLine sources={boardSources} cronRuns={cronRuns.status} compact={compact} onOpen={onOpen} />
              {disconnectedSince !== null && (
                <p className="cockpit-note m-0 mt-1" role="status">
                  <Clocked text={`Not connected since ${formatClock(disconnectedSince)}. Showing the last known state.`} />
                </p>
              )}
              {/* Since you looked, as one line, in place of the day paragraph (at the desk it
                  takes the paragraph's own slot). */}
              {!desk && !showToday && sinceEl}
            </header>

            {desk ? (
              <div data-testid="attention-desk" className="flex flex-1 flex-col">
                <TodayView {...todayProps} active={active} render={deskBoard} />
              </div>
            ) : (
              <>
                {todayMounted && (
                  <div data-testid="attention-today-pane" className={cn('flex flex-1 flex-col', !showToday && 'hidden')}>
                    <TodayView {...todayProps} active={active && showToday} onShowNow={() => setSegment('now')} />
                  </div>
                )}
                {/* The first screen holds the first decision: Failing and Waiting on you lead, the
                    facade follows as the Agents section, then Since you looked. */}
                <div data-testid="attention-now-pane" className={cn('flex flex-1 flex-col gap-5 pb-4', showToday && 'hidden')}>
                  {allClear ? allClearBlock : (
                    <>
                      {failingSection}
                      {decideSection}
                    </>
                  )}
                  {(facade.rows.length > 0 || agents.length === 0) && (
                    <Section id="attention-agents" title="Agents" compact={compact}>
                      {facadeEl}
                    </Section>
                  )}
                  {sinceSection()}
                  {handledList}
                  <span className="flex-1" />
                  {askDock(!plate)}
                </div>
              </>
            )}
            <div role="status" aria-live="polite" aria-atomic="true" data-testid="attention-announcer" className="sr-only">
              {announcement}
            </div>
          </div>
        </TriageProvider>
      </div>
    </div>
  );
}

/** Now | Today on phones: a small tab control on the heading row, not a full-width switch. */
function SegmentTabs({
  segment,
  onChange,
}: {
  segment: AttentionSegment;
  onChange: (segment: AttentionSegment) => void;
}) {
  const option = (value: AttentionSegment, label: string) => (
    <button
      type="button"
      aria-pressed={segment === value}
      data-active={segment === value}
      onClick={() => onChange(value)}
      className="shell-chip min-h-[2.933rem]! px-3!"
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Attention view" className="seg-track shrink-0">
      {option('now', 'Now')}
      {option('today', 'Today')}
    </div>
  );
}

/**
 * The one quiet line under the heading when a source could not be read or is turned off
 * (The Default Chrome Rule): what failed, with its own words, and where to look. A normal board
 * has no such line, and a lost gateway is told by the board's own notice instead.
 */
function SourceLine({
  sources,
  cronRuns,
  compact,
  onOpen,
}: {
  sources: AttentionSources;
  cronRuns: SourceStatus;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
}) {
  const unreadable = (['tasks', 'proposals', 'crons', 'approvals', 'asks'] as AttentionSource[])
    .map((source) => ({ source, status: statusOf(sources, source) }))
    .filter(({ status }) => status.state === 'error' && status.error !== NOT_CONNECTED);
  const named = unreadable.map(({ source, status }) => ({ name: SOURCE_NAMES[source], error: status.error?.trim() }));
  // Run history is read only when the cron list was; without it, the Crons words speak for both.
  if (cronRuns.state === 'error' && sources.crons.state === 'live' && cronRuns.error !== NOT_CONNECTED) {
    named.push({ name: 'Cron runs', error: cronRuns.error?.trim() });
  }
  const tasksOff = sources.tasks.state === 'off';
  if (named.length === 0 && !tasksOff) return null;
  const words = named.map(({ name, error }, index) => {
    const lead = index === 0 ? name : name.toLowerCase();
    return error ? `${lead} (${error})` : lead;
  });
  const sentence = named.length > 0
    ? `${joinWords(words)} could not be read, so this may be incomplete.`
    : '';
  const panels = [...new Set(unreadable.map(({ source }) => (
    source === 'crons' ? 'crons' : source === 'tasks' || source === 'proposals' ? 'tasks' : null
  )).filter((panel): panel is 'crons' | 'tasks' => panel !== null))];
  if (named.some(({ name }) => name === 'Cron runs') && !panels.includes('crons')) panels.push('crons');
  return (
    <p data-testid="attention-source-line" className="m-0 flex max-w-[90ch] flex-wrap items-center gap-x-2 text-[0.8rem] leading-normal text-muted-foreground">
      <span>{[sentence, tasksOff ? 'Tasks are turned off.' : ''].filter(Boolean).join(' ')}</span>
      {panels.map((panel) => (
        <button
          key={panel}
          type="button"
          onClick={() => onOpen({ type: 'source', source: panel })}
          className={cn(variantClass('text', compact), 'text-[0.8rem]')}
        >
          {panel === 'crons' ? 'Open Crons' : 'Open Tasks'}
        </button>
      ))}
    </p>
  );
}

function Section({
  id,
  title,
  count,
  countLabel,
  countTitle,
  aside,
  compact,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  countLabel?: string;
  /** How the section is ordered, on hover over the count. */
  countTitle?: string;
  aside?: React.ReactNode;
  compact: boolean;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <div className={cn('flex flex-wrap items-center gap-x-2 border-b border-border', compact ? 'min-h-11 px-4' : 'min-h-7')}>
        {/* Focus lands here when the last item of the section leaves. */}
        <h2 id={id} tabIndex={-1} className="m-0 text-[0.867rem] font-semibold text-foreground outline-none">{title}</h2>
        {count !== undefined && (
          <span data-testid={`${id}-count`} title={countTitle} className="font-mono text-[0.8rem] tabular text-muted-foreground">
            {countLabel ? `${count} ${countLabel}` : count}
          </span>
        )}
        <span className="flex-1" />
        {aside}
      </div>
      {children}
    </section>
  );
}

function EmptyLine({ compact, hidden, children }: { compact: boolean; hidden: boolean; children: React.ReactNode }) {
  if (hidden) return null;
  return <p className={cn('m-0 text-[0.867rem] text-muted-foreground', compact && 'px-4')}>{children}</p>;
}

/** Sources that keep a section from being trusted as empty: loading, unreadable, or (for decisions) off. */
function hasNotes(sources: AttentionSources, section: SectionId): boolean {
  return SECTION_SOURCES[section].some((source) => {
    const status = statusOf(sources, source);
    if ((source === 'approvals' || source === 'asks') && status.state === 'off') return false;
    return status.state === 'loading' || status.state === 'error' || (section === 'decide' && status.state === 'off');
  });
}

/**
 * What a section is still waiting for. A source that could not be read or is turned off is said
 * once, in the board's line under the heading (SourceLine); the section then shows what it has.
 */
function SectionNotes({
  sources,
  relevant,
  compact,
}: {
  sources: AttentionSources;
  relevant: AttentionSource[];
  compact: boolean;
}) {
  const tasksOff = sources.tasks.state === 'off';
  const loading = relevant.filter((source) => (
    statusOf(sources, source).state === 'loading' && !(source === 'proposals' && tasksOff)
  ));
  if (loading.length === 0) return null;
  return (
    <p className={cn('m-0 text-[0.867rem] text-muted-foreground', compact && 'px-4')}>
      {`Loading ${joinWords(loading.map((source) => SOURCE_NAMES[source].toLowerCase()))}.`}
    </p>
  );
}

function SeenLine({
  items,
  compact,
  render,
}: {
  items: AttentionItem[];
  compact: boolean;
  render: (items: AttentionItem[]) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'flex cursor-pointer items-center self-start text-[0.8rem] text-muted-foreground hover:text-foreground',
          compact ? 'min-h-11 px-4' : 'min-h-7',
        )}
      >
        {`Seen (${items.length})`}
      </button>
      {open && render(items)}
    </div>
  );
}
