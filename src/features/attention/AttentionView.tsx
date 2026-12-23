/**
 * The Attention Switchboard: one page ordered by operator action on the left and live fleet
 * execution on the right.
 *
 * On desktop:
 * - Header: urgency-ordered mono counts ("1 failing · 4 waiting on you · 8 working · 2 later"),
 *   a collapsible two-sentence Day Brief (or the composed "Since HH:MM" catch-up line when back
 *   from >= 30 minutes away), Refresh, and `?` keyboard shortcuts.
 * - Left column:
 *   1. Needs you: unified triage queue: pending `ask_user` prompts (AttentionQuestionCard),
 *      exec approvals, unseen failures, reviews, proposals, and chat questions, with inline
 *      Later snoozing, folded same-kind batches, and 6-second Undo receipts. Exactly one warm
 *      Cantaloupe button appears on the #1 item; when Needs you is clear, Send in the Ask box
 *      takes the warm fill back (The One Warm Control Rule).
 *   2. Completed today: unified trail of finished tasks, merged PRs, recovered/healthy crons,
 *      earlier chats with model-written gists, and pre-04:00 finishes since the last look,
 *      filterable by All | Tasks & PRs | Chats.
 *   3. Multi-agent AskBox docked sticky at the bottom of the column; when nothing waits or
 *      fails, it stands instead in the Needs you card with Give X work, as on phones.
 * - Right column:
 *   Working (SlotRack): every concurrent task run, spawned subagent, cron run, and active
 *   chat slot grouped by agent family with live MorphPane shapes, tool MetaSwap, context %,
 *   automatic 2-up shard grid at 4+ slots, inline task Stop, and a single quiet idle-agent bar.
 *
 * On phones, one scroll organized by work (no tabs; jumps scroll to a section):
 * - The date and the counts, then the lead item on the warm card (an `ask_user` prompt, the lead
 *   decision, or when nothing else waits, the lead unseen failure on StartHerePlate with its
 *   evidence behind Details).
 * - Also needs you (or Failing): remaining items as tinted cards with one button each, swipeable.
 * - Working (PhoneMotion), Idle with Give work, then Done today and the rest of Today.
 * - The AskBox docked at the bottom; it reads "Reply to X" when X's question is waiting, since
 *   what is typed goes into that answer. When nothing waits or fails, the top card holds it instead.
 */

import { NativeApprovalCard } from './NativeApprovalCard';
import { useNativeApprovals } from './useNativeApprovals';
import { rosterAttention } from './rosterAttention';
import { promptSessions } from '@/features/questions/questionModel';
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronRight } from 'lucide-react';
import { NightReplies } from './NightReplies';
import './night-desk.css';
import { useGateway } from '@/contexts/GatewayContext';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useSessionContext } from '@/contexts/SessionContext';
import { optionValue, type QuestionPrompt } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import {
  getSessionAgentId,
  getTopLevelAgentSessions,
  isCronRunSessionKey,
  isCronSessionKey,
  isPlaceholderIdentityName,
  isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import { nameHueStyle, useAgentHues } from '@/lib/agentColors';
import { isGranularLive, isSessionLive } from '@/lib/paneState';
import { timeAgo } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { getSessionKey, type Session } from '@/types';
import { OUTLINE_BUTTON, TEXT_BUTTON, variantClass } from './actionStyles';
import { commandInSight } from './approvalCommand';
import { placeArrivals } from './arrivals';
import { StartHerePlate } from './AttentionCard';
import { AttentionQuestionCard } from './AttentionQuestionCard';
import { AskBox, type AskTarget, type ReplyConfig } from './AttentionReply';
import { AttentionRow } from './AttentionRow';
import { useAttentionJump, useAttentionSegment, type AttentionSegment } from './attentionSegment';
import { readLastLook, writeLastLook } from './attentionStorage';
import { publishBoardFleet } from './boardFleet';
import { noteJudgedAsks } from './carriedAsks';
import {
  failingItems,
  formatClock,
  headlineFor,
  kindWord,
  NOT_CONNECTED,
  noteLine,
  reasonFor,
} from './briefCopy';
import { FAILURE_WINDOW_MS, FIRST_RUN_WINDOW_MS, sourcesAllLive } from './buildAttention';
import { answeringAsks, askChatKeys, asksRead, buildBoard, chatKeysToday, type AnsweredAsk } from './buildBoard';
import {
  batchReceiptText,
  receiptText,
  useDeferredActions,
  type ActionSender,
  type PendingAction,
} from './deferredActions';
import { useExecApprovals } from './execApprovals';
import { FoldRow } from './FoldRow';
import { foldAction, foldRows, type Fold } from './folds';
import type { ItemView } from './itemPresentation';
import { questionNavKey } from './itemCommands';
import { KeyHint } from './KeyHint';
import { PhoneHead } from './PhoneHead';
import { canDismiss, dismissRequest, isDismissal, isParked, laterKeyOf, laterReceipt, laterRequest, postLater, type LaterChoice } from './later';
import { LaterGroup, type LaterControl } from './LaterMenu';
import { HandledList, ReceiptLine } from './Receipts';
import { ShortcutsPanel } from './ShortcutsPanel';
import { AWAY_MS, composeSinceLine, type SinceClause } from './sinceLine';
import { buildWorkingSlots, slotNavKey, type IdleAgent } from './slots/buildWorkingSlots';
import { PhoneMotion, SlotRack, type LiveSlotWork } from './slots/SlotRack';
import { summaryAwaited } from './summaryShimmer';
import type { SwipeConfig } from './SwipeRow';
import { Clocked, DotRow } from './textBits';
import { startOfLocalDay, WORKING_DAY_HOUR } from './today/buildDay';
import { dayHeading } from './today/dayHeading';
import type { TodaySection } from './today/todaySections';
import { TodayView, type TodayParts } from './today/TodayView';
import { useCronRuns } from '@/features/workspace/hooks/useCronRuns';
import {
  createComposer,
  createExpandedStore,
  createLaterMenuStore,
  findNavItem,
  focusNavItem,
  TriageProvider,
  type CommandHandler,
  type ItemCommand,
  type Triage,
} from './triage';
import type { AttentionItem, AttentionSource, AttentionSources, OpenTarget, SourceStatus } from './types';
import {
  ACTION_COPY,
  actionsFor,
  postAction,
  type ActionId,
  type AttentionActionsConfig,
} from './useAttentionActions';
import { useAttentionSources } from './useAttentionSources';
import { useAttentionSummaries, type ThreadSummary } from './useAttentionSummaries';
import { scrollBehavior, useBoardKeys } from './useBoardKeys';
import { useInlineReplies, type InlineReply } from './useInlineReplies';
import { useLater } from './useLater';
import { useSeen } from './useSeen';
import { createCommittedCell, useStableOrder, type StableOrder } from './useStableOrder';

type Polled = 'tasks' | 'proposals' | 'crons';
type PolledStatuses = Record<Polled, SourceStatus>;
type CompletedFilter = 'all' | 'tasks' | 'chats';

const POLLED: Polled[] = ['tasks', 'proposals', 'crons'];
const TICK_MS = 5 * 60_000;
const LOADING: SourceStatus = { state: 'loading' };
const SESSIONS_LIVE: SourceStatus = { state: 'live' };
const DISCONNECTED: SourceStatus = { state: 'error', error: NOT_CONNECTED };
/** The session list over a dropped line, as old as the drop. */
const keptSince = (at: number | null | undefined): SourceStatus => (at == null ? DISCONNECTED : { ...DISCONNECTED, checkedAt: at });
const SWIPE_ACTIONS = new Set<ActionId>(['approve', 'approve-proposal', 'allow-once', 'retry', 'run-cron']);
const HIT_MS = 1_600;
const MAX_SUMMARY_KEYS = 50;
function parseSessionTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 && value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber)) return asNumber > 0 && asNumber < 1e12 ? asNumber * 1000 : asNumber;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function sessionActivityMs(session: Session | undefined): number {
  if (!session) return 0;
  const times = [
    parseSessionTimestamp(session.updatedAt),
    parseSessionTimestamp(session.lastActivityAt),
    parseSessionTimestamp(session.lastActivity),
    parseSessionTimestamp(session.endedAt),
  ].filter((t): t is number => t !== undefined);
  return times.length > 0 ? Math.max(...times) : 0;
}
const BRIEF_HIDDEN_KEY = 'nerve:attention:briefHidden';
/** The default agent's main chat, which the gateway creates with its first message. */
const DEFAULT_AGENT_MAIN_KEY = 'agent:main:main';
/** A receipt among the phone's cards stands as a card of its own. */
const PHONE_RECEIPT = 'attention-card border-b-0';

const SOURCE_NAMES: Record<AttentionSource, string> = {
  tasks: 'Tasks',
  proposals: 'Proposals',
  crons: 'Crons',
  sessions: 'Sessions',
  approvals: 'Approvals',
  asks: 'Chats',
};

type SectionId = 'needs-you' | 'agents' | 'finished';

interface RowOptions {
  seen?: boolean;
  placement?: 'row' | 'detail';
  history?: boolean;
  nav?: boolean;
  later?: boolean;
  swipe?: boolean;
  /** Phones: the row is a card among what waits or fails. */
  card?: boolean;
}

const SECTION_SOURCES: Record<SectionId, AttentionSource[]> = {
  'needs-you': ['tasks', 'proposals', 'crons', 'sessions', 'approvals', 'asks'],
  agents: ['sessions'],
  finished: ['tasks', 'crons'],
};

interface Gate {
  armed: boolean;
  baseline: PolledStatuses | null;
  awaitSessions: boolean;
}

const OPEN_GATE: Gate = { armed: false, baseline: null, awaitSessions: false };
const OPEN_GATE_AWAITING_SESSIONS: Gate = { armed: false, baseline: null, awaitSessions: true };

interface Link {
  seen: 'none' | 'attempted' | 'connected';
  lostAt: number | null;
  reconnects: number;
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

function readBriefHidden(): boolean {
  try {
    return localStorage.getItem(BRIEF_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeBriefHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(BRIEF_HIDDEN_KEY, '1');
    else localStorage.removeItem(BRIEF_HIDDEN_KEY);
  } catch {
    // ignore blocked storage
  }
}

function hasAnswered(status: SourceStatus, before: SourceStatus | undefined): boolean {
  if (status.state === 'off') return true;
  if (status.state === 'loading') return false;
  return status !== before;
}

function answeredSince(status: SourceStatus, at: number): boolean {
  if (status.state === 'loading') return false;
  if (status.state !== 'live') return true;
  return (status.checkedAt ?? 0) > at;
}

function navKeysIn(root: HTMLElement | null, selector: string): string[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(`${selector} [data-nav-key]`)].map(
    (el) => el.dataset.navKey ?? '',
  );
}

function nextAnnouncement(previous: string, text: string): string {
  return previous === text ? `${text}\u00a0` : text;
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

function statusOf(sources: AttentionSources, source: AttentionSource): SourceStatus {
  return (
    (source === 'approvals' ? sources.approvals : source === 'asks' ? sources.asks : sources[source]) ?? {
      state: 'off',
    }
  );
}

function usePlateKey(keys: string[], epoch: number | string, prefer: string | null): string | undefined {
  const [cell] = useState(() => createCommittedCell<{ epoch: number | string; key: string | undefined } | null>(null));
  const state = cell.read();
  let current: { epoch: number | string; key: string | undefined };
  if (!state) {
    current = { epoch, key: prefer !== null && keys.includes(prefer) ? prefer : keys[0] };
  } else if (prefer !== null && state.key !== prefer && keys.includes(prefer)) {
    current = { epoch, key: prefer };
  } else if (state.epoch !== epoch || state.key === undefined || !keys.includes(state.key)) {
    current = { epoch, key: keys[0] };
  } else {
    current = state;
  }
  useLayoutEffect(() => {
    cell.commit(current);
  });
  return current.key;
}

/** A summary-inferred chat ask yields to its session's `ask_user` prompt: it gets no row of its own. */
function yieldsToPrompt(item: AttentionItem, promptSessionKeys: ReadonlySet<string>): boolean {
  return item.kind === 'ask' && promptSessionKeys.has(item.detail.sessionKey ?? '');
}

/** Whether an answer to this prompt may hold something private. */
function asksPrivately(questions: QuestionsApi | null, promptId: string | undefined): boolean {
  return Boolean(promptId && questions?.state.prompts[promptId]?.questions.some((q) => q.isSecret));
}

/** A raised flag's key in keyboard triage. */
const flagNavKey = (sessionKey: string) => `flag:${sessionKey}`;

function questionAttentionItem(prompt: QuestionPrompt, agentId: string | undefined): AttentionItem {
  const firstQ = prompt.questions[0]?.question ?? 'Agent question';
  return {
    key: questionNavKey(prompt.id),
    source: 'asks',
    sourceId: prompt.id,
    kind: 'ask',
    section: 'decide',
    title: firstQ,
    ownerId: agentId,
    updatedAt: prompt.createdAtMs,
    deadline: prompt.expiresAtMs,
    priority: 'high',
    freshness: 'live',
    open: prompt.sessionKey ? { type: 'session', key: prompt.requesterSessionKey ?? prompt.sessionKey } : null,
    detail: { sessionKey: prompt.sessionKey },
  };
}

export interface AttentionViewProps {
  night?: boolean;
  /** The view is on screen; sources poll only while it is. */
  active: boolean;
  /** Phone layout: one column of rows with a segmented view switch. */
  compact: boolean;
  kanbanEnabled: boolean;
  onOpen: (target: OpenTarget) => void;
}

interface AttentionViewInnerProps extends AttentionViewProps {
  sessionCtx: ReturnType<typeof useSessionContext>;
}

function areAttentionInnerPropsEqual(prev: AttentionViewInnerProps, next: AttentionViewInnerProps): boolean {
  if (!prev.active && !next.active) return true;
  return (
    prev.active === next.active &&
    prev.compact === next.compact &&
    prev.kanbanEnabled === next.kanbanEnabled &&
    prev.onOpen === next.onOpen &&
    prev.night === next.night &&
    prev.sessionCtx === next.sessionCtx
  );
}

export const AttentionView = memo(
  function AttentionView(props: AttentionViewProps) {
    const sessionCtx = useSessionContext();
    return <AttentionViewInner {...props} sessionCtx={sessionCtx} />;
  },
  (prev, next) =>
    (!prev.active && !next.active) ||
    (prev.active === next.active &&
      prev.compact === next.compact &&
      prev.kanbanEnabled === next.kanbanEnabled &&
      prev.onOpen === next.onOpen &&
      prev.night === next.night),
);

const AttentionViewInner = memo(function AttentionViewInner({
  active,
  compact,
  kanbanEnabled,
  onOpen,
  night = false,
  sessionCtx,
}: AttentionViewInnerProps) {
  const { tasks, proposals, crons, sources: polled, refresh } = useAttentionSources({ active, kanbanEnabled });
  const { sessions, sessionsStale = false, sessionsLoading, sessionsReady, sessionsError, sessionsUpdatedAt, refreshSessions, agentStatus, streamedTokens, busyState, replyMarkers } = sessionCtx;
  const questions = useQuestionsContext();
  const gateway = useGateway();
  const { connectionState } = gateway;
  const connected = connectionState === 'connected';
  const isOnline = useOnlineStatus();
  const [segment] = useAttentionSegment();
  const jumpNonce = useAttentionJump();
  const desk = !compact;
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [resumeSignal, setResumeSignal] = useState(0);
  const [reconnectSignal, setReconnectSignal] = useState(0);
  const prevConnectedRef = useRef(connected);
  const [briefHidden, setBriefHidden] = useState(() => readBriefHidden());
  const [completedFilter, setCompletedFilter] = useState<CompletedFilter>('all');

  const [prevActive, setPrevActive] = useState(active);
  const [inactiveAt, setInactiveAt] = useState<number | null>(() => (active ? null : Date.now()));
  const [gate, setGate] = useState<Gate>(() => ({ armed: active, baseline: null, awaitSessions: false }));
  const [epoch, setEpoch] = useState(0);
  const [lastLook, setLastLook] = useState(() => readLastLook());
  const [lookStart, setLookStart] = useState(() => Date.now());
  const [sinceDone, setSinceDone] = useState(false);
  const [tick, setTick] = useState(() => Date.now());
  const [link, setLink] = useState<Link>(() => ({ seen: connected ? 'connected' : 'none', lostAt: null, reconnects: 0 }));
  const [expandedStore] = useState(() => createExpandedStore());

  const [, setExpandedSync] = useState(0);
  const [sinceOpen, setSinceOpen] = useState(false);
  const [belowFoldReady, setBelowFoldReady] = useState(() => !compact);

  let currentGate = gate;
  let currentLastLook = lastLook;
  let currentLookStart = lookStart;
  let currentTick = tick;
  let currentSinceDone = sinceDone;
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) {
      const nowMs = Date.now();
      currentGate = { armed: true, baseline: polled, awaitSessions: false };
      currentTick = nowMs;
      setTick(nowMs);
      const awaySince = inactiveAt ?? readLastLook();
      setInactiveAt(null);
      if (awaySince !== null && nowMs - awaySince >= AWAY_MS) {
        const previousLook = awaySince;
        currentLastLook = previousLook;
        currentLookStart = nowMs;
        currentSinceDone = false;
        setLastLook(previousLook);
        setLookStart(nowMs);
        setSinceDone(false);
      }
    } else {
      setInactiveAt(Date.now());
    }
  }
  const awayAtOpen = currentLastLook !== null && currentLookStart - currentLastLook >= AWAY_MS;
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
  const sourcesReady = POLLED.every((source) => polled[source].state !== 'loading') && sessionsAnswered;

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
      if (away >= AWAY_MS) newLook.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      writeLastLook(Date.now());
    };
  }, [active]);

  useEffect(() => {
    setLink((prev) => {
      if (connectionState === 'connected') {
        if (prev.seen === 'connected' && prev.lostAt === null) return prev;
        return {
          seen: 'connected',
          lostAt: null,
          reconnects: prev.lostAt !== null ? prev.reconnects + 1 : prev.reconnects,
        };
      }
      if (connectionState === 'connecting' && prev.seen === 'none') return { ...prev, seen: 'attempted', lostAt: null };
      const failed = prev.seen === 'connected' || (prev.seen === 'attempted' && connectionState === 'disconnected');
      return failed && prev.lostAt === null ? { ...prev, lostAt: Date.now() } : prev;
    });
  }, [connectionState]);

  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (!wasConnected && connected) {
      setReconnectSignal((n) => n + 1);
    }
  }, [connected]);

  const native = useNativeApprovals(active, refreshSignal);
  const progressEnabled = active && connected && !sessionsError && sessionsReady !== false &&
    gateway.nativeAttention?.progress && gateway.methods?.has('progressCard.get');
  const approvals = useExecApprovals({ active, connected, signal: refreshSignal });

  const latestSessionAt = useMemo(
    () => sessions.reduce((max, s) => Math.max(max, sessionActivityMs(s)), 0),
    [sessions],
  );
  const baseNow = Math.max(
    currentTick,
    latestSessionAt,
    approvals.status.checkedAt ?? 0,
    ...POLLED.map((source) => polled[source].checkedAt ?? 0),
  );
  const dayStart = startOfLocalDay(baseNow);
  // Derive the cron run window dynamically so overnight tabs advance across midnight and stay bounded.
  const defaultRunWindow = Math.max(
    currentLookStart - FIRST_RUN_WINDOW_MS,
    dayStart - FIRST_RUN_WINDOW_MS,
  );
  const runWindow = Math.max(
    dayStart - FAILURE_WINDOW_MS,
    currentLastLook ?? defaultRunWindow,
  );
  const cronRuns = useCronRuns({ active, crons, cronsStatus: polled.crons, dayStart, since: Math.min(runWindow, dayStart), signal: refreshSignal });
  const now = Math.max(baseNow, cronRuns.status.checkedAt ?? 0, cronRuns.dayStatus.checkedAt ?? 0);
  const laterList = useLater({ active, signal: refreshSignal });
  const { seen, status: seenStatus, mark: markSeenKeys } = useSeen({ active, signal: refreshSignal });

  const nextBoundary = useMemo(() => {
    let earliest: number | null = null;
    const consider = (ts: number | undefined) => {
      if (typeof ts === 'number' && ts > now && (earliest === null || ts < earliest)) earliest = ts;
    };
    for (const entry of laterList.entries.values()) {
      if (entry.wake === 'time') consider(entry.until);
    }
    for (const session of sessions) consider(session.agentStatus?.expiresAt);
    for (const approval of approvals.approvals) consider(approval.expiresAt);
    if (questions) {
      for (const prompt of Object.values(questions.state.prompts)) {
        if (prompt.status === 'pending') consider(prompt.expiresAtMs);
      }
    }
    return Math.min(
      nextLocalHour(now, 0),
      nextLocalHour(now, WORKING_DAY_HOUR),
      ...(earliest !== null ? [earliest] : []),
    );
  }, [laterList.entries, approvals.approvals, questions, now, sessions]);

  useEffect(() => {
    if (!active) return;
    let tickId: ReturnType<typeof setInterval> | null = null;
    let boundaryId: ReturnType<typeof setTimeout> | null = null;

    const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const stop = () => {
      if (tickId !== null) {
        clearInterval(tickId);
        tickId = null;
      }
      if (boundaryId !== null) {
        clearTimeout(boundaryId);
        boundaryId = null;
      }
    };

    const scheduleBoundary = () => {
      if (boundaryId !== null) return;
      const remaining = nextBoundary - Date.now();
      const delay = Math.min(Math.max(0, remaining) + 25, 2_147_000_000);
      boundaryId = setTimeout(() => {
        boundaryId = null;
        const current = Date.now();
        if (current < nextBoundary) {
          scheduleBoundary();
          return;
        }
        setTick(current);
      }, delay);
    };

    const start = () => {
      if (tickId === null) {
        tickId = setInterval(() => setTick(Date.now()), TICK_MS);
      }
      scheduleBoundary();
    };

    if (isVisible()) start();

    const onVisibility = () => {
      if (!isVisible()) {
        stop();
      } else {
        setTick(Date.now());
        start();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [active, nextBoundary]);

  const outage = !connected && link.lostAt !== null;
  const agentsUnavailable = sessionsError || (!sessionsLoading && sessionsReady === false && !sessionsStale ? 'Can’t load agents' : null);
  // The gate holds the order, not the board: asked again, a source keeps its last answer on screen.
  const effectiveSources = useMemo<AttentionSources>(() => ({
    tasks: polled.tasks,
    proposals: polled.proposals,
    crons: polled.crons,
    sessions: outage ? keptSince(sessionsUpdatedAt) : sessionsLoading ? LOADING : agentsUnavailable
      ? { state: 'error', error: agentsUnavailable, checkedAt: sessionsUpdatedAt ?? undefined }
      // The line is back, but these are still the rows from before it dropped.
      : sessionsStale ? keptSince(sessionsUpdatedAt) : SESSIONS_LIVE,
    approvals: approvals.status.state === 'off' ? approvals.status : outage ? DISCONNECTED : approvals.status,
  }), [polled, sessionsLoading, sessionsStale, outage, agentsUnavailable, sessionsUpdatedAt, approvals.status]);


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

  // Sessions currently holding a structured `ask_user` prompt in QuestionsContext: those sessions
  // speak through AttentionQuestionCard directly, so duplicate summary-inferred chat asks yield to them
  // and buildBoard treats them as waiting rather than working.
  // While the line is down the board and its counts keep what was asked, and its controls wait.
  const questionsHeld = connectionState === 'reconnecting';
  const knownPrompts = questions?.known ?? questions?.state.prompts;
  const allPendingPrompts = useMemo(() => {
    if (!knownPrompts) return [];
    return Object.values(knownPrompts)
      .filter((p) => p.status === 'pending' && (p.expiresAtMs === undefined || p.expiresAtMs > now))
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
  }, [knownPrompts, now]);

  const promptSessionKeys = useMemo(
    () => new Set(allPendingPrompts.flatMap((p) => (p.sessionKey ? [p.sessionKey] : []))),
    [allPendingPrompts],
  );

  // Rows kept over a dropped line keep their flags, like everything else the Desk counts from them.
  const flags = useMemo(() => !sessionsError && (sessionsStale || (connected && sessionsReady !== false))
    ? rosterAttention(sessions, now).filter(flag => !promptSessionKeys.has(flag.key))
    : [], [connected, sessionsStale, sessionsError, sessionsReady, sessions, now, promptSessionKeys]);
  const structured = useMemo(() => new Set([...promptSessionKeys, ...flags.map(flag => flag.key)]), [promptSessionKeys, flags]);
  const extraCount = flags.length + native.count;
  const nativeFailed = native.failed;
  // Approvals that were not read yet, or could not be, are not a clear board.
  const nativeUnknown = nativeFailed || !native.ready;
  const nativeCards = (
    <>
      {nativeFailed && <p role="status" className="text-sm text-muted-foreground">Some OpenClaw approvals could not be checked.</p>}
      {[native.plugins, native.system].map(queue => queue.rows.map(row =>
        <NativeApprovalCard key={row.id} row={row} reload={queue.reload} />))}
      {flags.map(flag => (
        <button type="button" key={flag.key} data-nav-key={flagNavKey(flag.key)} data-nav-head="" className="attention-card flex min-w-0 flex-col gap-1 p-3 text-left"
          onClick={() => onOpen({ type: 'session', key: flag.key })}>
          <span className="break-all text-xs text-muted-foreground">{flag.label} · {flag.key}</span>
          <span className="break-words">{flag.note}</span>
        </button>
      ))}
    </>
  );

  const replyStore = useInlineReplies();
  const chatKeys = useMemo(() => chatKeysToday(sessions, now).filter(key => !structured.has(key)), [sessions, now, structured]);
  const askKeys = useMemo(() => askChatKeys(sessions, now, laterList.entries).filter(key => !structured.has(key)), [sessions, now, laterList.entries, structured]);
  const trackedChatKeys = useMemo(() => [...new Set([...askKeys, ...chatKeys])], [askKeys, chatKeys]);
  const baseSummaryKeySet = useMemo(
    () => new Set(trackedChatKeys.slice(0, MAX_SUMMARY_KEYS)),
    [trackedChatKeys],
  );
  const [itemSummaryId, setItemSummaryId] = useState('');
  const summaryKeys = useMemo(() => {
    const items = itemSummaryId ? itemSummaryId.split('\n').map((entry) => entry.slice(0, entry.lastIndexOf('@'))) : [];
    return [...new Set([...items, ...askKeys, ...chatKeys])].slice(0, MAX_SUMMARY_KEYS);
  }, [itemSummaryId, askKeys, chatKeys]);
  const repliesEnded = useSyncExternalStore(
    replyStore.subscribe,
    () => summaryKeys.map((key) => replyStore.get(key)?.endedAt ?? '').join('|'),
  );
  const { chatsSignal, summaryKeySignals } = useMemo(() => {
    const byKey = new Map(sessions.map((session) => [getSessionKey(session), session] as const));
    const itemStamps = new Map<string, string>();
    if (itemSummaryId) {
      for (const entry of itemSummaryId.split('\n')) {
        const cut = entry.lastIndexOf('@');
        if (cut > 0) itemStamps.set(entry.slice(0, cut), entry.slice(cut + 1));
      }
    }
    const endedList = repliesEnded.split('|');
    const endedByKey = new Map<string, string>();
    summaryKeys.forEach((key, index) => {
      if (endedList[index]) endedByKey.set(key, endedList[index]);
    });
    const chatParts = trackedChatKeys.map((key) => {
      const session = byKey.get(key);
      const live = session && isSessionLive(session, busyState, agentStatus) ? 1 : 0;
      const at = live ? 'live' : sessionActivityMs(session);
      return `${key}:${at}:${live}`;
    });
    const perKey: Record<string, string> = {};
    for (const key of summaryKeys) {
      const session = byKey.get(key);
      const live = session && isSessionLive(session, busyState, agentStatus) ? 1 : 0;
      // Omit rolling activity timestamps while a session is live so active runs do not re-trigger summaries.
      const at = live ? 'live' : sessionActivityMs(session);
      const ended = endedByKey.get(key) ?? '';
      const itemAt = itemStamps.get(key) ?? '';
      perKey[key] = `${at}:${live}:${ended}:${itemAt}`;
    }
    return { chatsSignal: chatParts.join('|'), summaryKeySignals: perKey };
  }, [trackedChatKeys, summaryKeys, itemSummaryId, repliesEnded, sessions, busyState, agentStatus]);
  const summaryForceSignal = `${refreshSignal}|${resumeSignal}|${reconnectSignal}`;
  const summaries = useAttentionSummaries({
    active,
    sessionKeys: summaryKeys,
    signal: `${refreshSignal}|${resumeSignal}|${reconnectSignal}|${itemSummaryId}|${repliesEnded}|${chatsSignal}`,
    forceSignal: summaryForceSignal,
    keySignals: summaryKeySignals,
  });
  const chatSummariesError = effectiveSources.sessions.state === 'live'
    && trackedChatKeys.some((key) => summaries[key]?.status === 'error');
  // The chat questions read here are carried for the top bar's count while another view is open,
  // where no chat is judged (see carriedAsks).
  useEffect(() => {
    if (active) noteJudgedAsks(summaries, sessions);
  }, [active, summaries, sessions]);

  const itemSendsId = useSyncExternalStore(replyStore.subscribe, () =>
    JSON.stringify(
      replyStore.keys().flatMap((key) => {
        const reply = replyStore.get(key);
        return reply?.origin === 'item' && reply.status !== 'error' ? [[key, reply.id]] : [];
      }),
    ),
  );
  const itemSends = useMemo(() => JSON.parse(itemSendsId) as Array<[string, string]>, [itemSendsId]);
  const [answering, setAnswering] = useState<ReadonlyMap<string, AnsweredAsk>>(() => new Map());
  const askedSummaries = useMemo(() => new Set(summaryKeys), [summaryKeys]);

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
  // The chats whose ask the board has read: read again, they keep the board as it was meanwhile.
  const [askReadCell] = useState(() => createCommittedCell<ReadonlySet<string>>(new Set()));
  const nextAskRead = asksRead(askReadCell.read(), summaries);
  useLayoutEffect(() => {
    askReadCell.commit(nextAskRead);
  });

  const board = useMemo(
    () =>
      buildBoard({
        now,
        lastLook: currentLastLook,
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
        asksRead: nextAskRead,
        agentNames,
        later: laterList.entries,
        answering,
        structured,
        awaitingSessions: promptSessionKeys,
      }),
    [
      now,
      currentLastLook,
      seen,
      tasks,
      proposals,
      crons,
      cronRuns.runs,
      approvals.approvals,
      sessions,
      agentStatus,
      busyState,
      effectiveSources,
      summaries,
      summariesStale,
      askedSummaries,
      nextAskRead,
      agentNames,
      laterList.entries,
      answering,
      structured,
      promptSessionKeys,
    ],
  );
  const nextAnswering = answeringAsks(answering, itemSends, board.brief.decide);
  if (nextAnswering !== answering) setAnswering(nextAnswering);
  const brief = board.brief;
  const boardSources = brief.sources;

  const approvalsSettled = approvals.status.state !== 'loading' || !connected;
  const [asksSettledCell] = useState(() => createCommittedCell<number | null>(null));
  const nextAsksSettledIn = boardSources.asks?.state !== 'loading' ? currentEpoch : asksSettledCell.read();
  useLayoutEffect(() => {
    asksSettledCell.commit(nextAsksSettledIn);
  });
  const asksSettled = nextAsksSettledIn === currentEpoch || boardSources.asks?.state !== 'loading';

  const approvalItems = useMemo(() => brief.decide.filter((item) => item.kind === 'approval'), [brief]);
  const otherDecisions = useMemo(
    () => brief.decide.filter((item) => item.kind !== 'approval' && !yieldsToPrompt(item, promptSessionKeys)),
    [brief, promptSessionKeys],
  );
  const decideEpoch = `${currentEpoch}:${approvalsSettled ? 'settled' : 'loading'}:${asksSettled ? 'settled' : 'loading'}`;
  const approvalOrder = useStableOrder(approvalItems, decideEpoch);
  const decisionOrder = useStableOrder(otherDecisions, `${currentEpoch}:${asksSettled ? 'settled' : 'loading'}`);
  const decideNew = useMemo(
    () => new Set([...approvalOrder.newKeys, ...decisionOrder.newKeys]),
    [approvalOrder, decisionOrder],
  );
  const blocked = useStableOrder(brief.blocked, currentEpoch);
  const finished = useStableOrder(brief.finished, currentEpoch);

  const rpc = gateway.rpc;
  const putLater = laterList.put;
  const questionsRef = useRef(questions);
  useEffect(() => {
    questionsRef.current = questions;
  });
  const sendAction = useCallback<ActionSender>(
    async (item, action, note, { keepalive, later }) => {
      if (action === 'later') {
        if (!later) throw new Error('No Later time');
        putLater(await postLater(later, keepalive));
        return;
      }
      if (action === 'skip-question') {
        // A refused skip leaves the question on the board with its error, as in the chat, and
        // is not counted as skipped.
        if (!questionsRef.current) throw new Error('Questions are not available');
        if (await questionsRef.current.skip(item.sourceId)) return;
        // Not taken: either the gateway refused it, or the question ended elsewhere in the window.
        const status = questionsRef.current?.state.prompts[item.sourceId]?.status;
        throw new Error(status === 'pending' ? 'the gateway did not take it' : 'the question had already ended');
      }
      return postAction(item, action, note, rpc, { keepalive, night });
    },
    [rpc, putLater, night],
  );
  const deferred = useDeferredActions(sendAction);
  useSyncExternalStore(deferred.subscribe, deferred.version);
  const deferredSentVersion = useSyncExternalStore(deferred.subscribe, deferred.sentVersion);
  const pendingOf = (item: AttentionItem) => deferred.pendingOf(item.key);

  const statusFor = (source: AttentionSource): SourceStatus =>
    source === 'approvals'
      ? approvals.status
      : source === 'sessions'
        ? SESSIONS_LIVE
        : source === 'asks'
          ? boardSources.asks ?? SESSIONS_LIVE
          : polled[source];

  const isHidden = useCallback(
    (item: AttentionItem) => {
      const sent = deferred.sentOf(item.key);
      return Boolean(sent) && sent!.action !== 'later' && !answeredSince(statusFor(item.source), sent!.at);
    },
    // The deferred store keeps its identity; sentVersion changes only when a send lands, so
    // pending Later/Dismiss clicks never invalidate slotsBoard or PhoneMotion.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deferred, deferredSentVersion, approvals.status, boardSources.asks, polled],
  );

  // Active structured `ask_user` prompts not currently parked in Later
  const activeQuestions = useMemo(() => {
    return allPendingPrompts.filter((prompt) => {
      const key = questionNavKey(prompt.id);
      const entry = laterList.entries.get(key);
      if (entry && isParked(entry, prompt.createdAtMs, now)) return false;
      return true;
    });
  }, [allPendingPrompts, laterList.entries, now]);

  const parkedQuestionItems = useMemo(() => {
    return allPendingPrompts.flatMap((prompt) => {
      const key = questionNavKey(prompt.id);
      const entry = laterList.entries.get(key);
      if (!entry || !isParked(entry, prompt.createdAtMs, now)) return [];
      const ownerId =
        prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
      return [{ item: questionAttentionItem(prompt, ownerId), entry, lane: 'waiting' as const }];
    });
  }, [allPendingPrompts, laterList.entries, now]);

  // Track items parked during this epoch so a scheduled Later wake-up auto-admits directly into Needs you.
  const [parkedSeen, setParkedSeen] = useState<{ epoch: number; keys: ReadonlySet<string> }>(
    () => ({ epoch: currentEpoch, keys: new Set() }),
  );
  const currentParkedKeys = board.later.map((p) => p.item.key);
  let knownParked = parkedSeen.epoch === currentEpoch ? parkedSeen.keys : new Set<string>();
  if (parkedSeen.epoch !== currentEpoch || currentParkedKeys.some((key) => !knownParked.has(key))) {
    const nextParked = new Set([...knownParked, ...currentParkedKeys]);
    setParkedSeen({ epoch: currentEpoch, keys: nextParked });
    knownParked = nextParked;
  }
  const isWokenLater = (item: AttentionItem) => knownParked.has(item.key);

  // Arrivals holding pill
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const holding = !hideNew;
  const heldOf = (items: AttentionItem[], newKeys: ReadonlySet<string>) =>
    holding
      ? items.filter((item) => newKeys.has(item.key) && !revealed.has(item.key) && !isHidden(item)).map((item) => item.key)
      : [];
  const settledCount = (items: AttentionItem[], newKeys: ReadonlySet<string>) =>
    items.filter((item) => !(newKeys.has(item.key) && !revealed.has(item.key)) && !isHidden(item) && !pendingOf(item))
      .length;
  const failingStable = failingItems(blocked.items);
  const decideStable = [...approvalOrder.items, ...decisionOrder.items];
  let heldFailing = heldOf(failingStable, blocked.newKeys);
  let heldDecide = heldOf(decideStable, decideNew);
  const replyingIn = new Set(itemSends.map(([key]) => key));
  const nextQuestions = decideStable
    .filter((item) => item.kind === 'ask' && replyingIn.has(item.detail.sessionKey ?? '') && heldDecide.includes(item.key))
    .map((item) => item.key);
  const wokenFailing = failingStable
    .filter((item) => heldFailing.includes(item.key) && isWokenLater(item))
    .map((item) => item.key);
  const wokenDecide = decideStable
    .filter((item) => heldDecide.includes(item.key) && isWokenLater(item))
    .map((item) => item.key);
  const autoReveal = [
    ...(heldFailing.length > 0 && settledCount(failingStable, blocked.newKeys) === 0 ? heldFailing : wokenFailing),
    ...(heldDecide.length > 0 && settledCount(decideStable, decideNew) === 0 ? heldDecide : [...nextQuestions, ...wokenDecide]),
  ];
  if (autoReveal.length > 0) {
    const next = new Set([...revealed, ...autoReveal]);
    setRevealed(next);
    heldFailing = heldFailing.filter((key) => !next.has(key));
    heldDecide = heldDecide.filter((key) => !next.has(key));
  }
  const heldKey = [...heldFailing, ...heldDecide].join('\n');
  const held = useMemo(() => new Set(heldKey ? heldKey.split('\n') : []), [heldKey]);
  const heldCount = held.size;

  const visible = (items: AttentionItem[]) => items.filter((item) => !isHidden(item));
  const place = (stable: AttentionItem[], ranked: AttentionItem[], newKeys: ReadonlySet<string>) =>
    holding ? placeArrivals(stable, ranked, newKeys, held) : stable;

  const decide = visible([
    ...place(approvalOrder.items, approvalItems, approvalOrder.newKeys),
    ...place(decisionOrder.items, otherDecisions, decisionOrder.newKeys),
  ]);
  const failing = visible(failingItems(place(blocked.items, brief.blocked, blocked.newKeys)));
  const finishedItems = visible(finished.items);
  const actionable = (items: AttentionItem[]) => items.filter((item) => !pendingOf(item));

  const pendingQuestionIdsKey = activeQuestions
    .filter((prompt) => Boolean(deferred.pendingOf(questionNavKey(prompt.id))))
    .map((prompt) => prompt.id)
    .join('\n');
  const actionableQuestions = useMemo(() => {
    if (!pendingQuestionIdsKey) return activeQuestions;
    const pendingSet = new Set(pendingQuestionIdsKey.split('\n'));
    return activeQuestions.filter((prompt) => !pendingSet.has(prompt.id));
  }, [activeQuestions, pendingQuestionIdsKey]);

  const [preferPlate, setPreferPlate] = useState<string | null>(null);
  const decidePlateCandidates = actionable(decide)
    .filter((item) => !board.answered.has(item.key))
    .map((item) => item.key);
  const failingPlateCandidates = actionable(failing).map((item) => item.key);
  // Promote the lead unseen failure onto StartHerePlate when there are no pending decisions.
  const plateCandidates = decidePlateCandidates.length > 0 ? decidePlateCandidates : failingPlateCandidates;
  const plateKey = usePlateKey(plateCandidates, decideEpoch, preferPlate);

  // Working slots derivation (replaces the hourly Facade)
  const slotsBoard = useMemo(
    () =>
      buildWorkingSlots({
        brief,
        sessions,
        agentStatus,
        busyState,
        streamedTokens,
        agentNames,
        summaries,
        isHidden,
        awaiting: promptSessionKeys,
        progress: progressEnabled ? { epoch: gateway.connectionEpoch, refresh: refreshSignal } : undefined,
      }),
    [brief, sessions, agentStatus, busyState, streamedTokens, agentNames, summaries, isHidden, promptSessionKeys, progressEnabled, gateway.connectionEpoch, refreshSignal],
  );

  // Top-level agent targets for the AskBox
  const topSessions = useMemo(() => getTopLevelAgentSessions(sessions), [sessions]);
  const mainSession = topSessions[0];
  const mainKey = mainSession ? getSessionKey(mainSession) : '';
  const mainId = mainKey ? getSessionAgentId(mainKey) : null;

  const ownerKey = useMemo(() => {
    const ids = new Set<string>();
    for (const list of [
      brief.decide,
      brief.blocked,
      brief.progress,
      brief.finished,
      brief.seen.blocked,
      brief.seen.finished,
    ]) {
      for (const item of list) if (item.ownerId) ids.add(item.ownerId);
    }
    for (const group of slotsBoard.groups) if (group.agentId) ids.add(group.agentId);
    for (const idle of slotsBoard.idle) ids.add(idle.agentId);
    for (const prompt of allPendingPrompts) {
      const id = prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) : null);
      if (id) ids.add(id);
    }
    if (mainId) ids.add(mainId);
    return [...ids].sort().join('|');
  }, [brief, slotsBoard, allPendingPrompts, mainId]);
  const ownerIds = useMemo(() => (ownerKey ? ownerKey.split('|') : []), [ownerKey]);
  const { hueFor } = useAgentHues(ownerIds);

  const askTargets = useMemo<AskTarget[]>(() => {
    // A new gateway lists no chat until the first message, yet its default agent is there to ask.
    if (topSessions.length === 0) return sessionsLoading || agentsUnavailable ? [] : [{ sessionKey: DEFAULT_AGENT_MAIN_KEY, agentId: 'main', initial: true }];
    return topSessions.flatMap((session) => {
      const sessionKey = getSessionKey(session);
      if (!sessionKey) return [];
      const agentId = getSessionAgentId(sessionKey) ?? undefined;
      const rawName = (agentId ? agentNames.get(agentId) : undefined) ?? session.identityName?.trim();
      const name =
        rawName && !isPlaceholderIdentityName(rawName)
          ? rawName
          : agentId === 'main'
            ? undefined
            : agentId;
      return [{ sessionKey, agentId, name, hue: agentId ? hueFor(agentId) : undefined }];
    });
  }, [topSessions, agentNames, hueFor, sessionsLoading, agentsUnavailable]);

  const [selectedAskKey, setSelectedAskKey] = useState<string>('');
  // On phones the box under the lead question answers it: an `ask_user` prompt from an agent's
  // main session takes a typed reply (onRouteQuestion), so the box points there until the operator
  // picks another agent. A question from a subagent cannot be answered from the box, so it points at
  // that agent's main room, never at whichever agent is listed first.
  const leadPrompt = compact ? actionableQuestions[0] : undefined;
  const leadPromptKey = leadPrompt?.sessionKey;
  const leadPromptAgent = leadPrompt
    ? leadPrompt.agentId ?? (leadPrompt.sessionKey ? getSessionAgentId(leadPrompt.sessionKey) ?? undefined : undefined)
    : undefined;
  const [draftOwner, setDraftOwner] = useState<{
    target: AskTarget;
    promptId?: string;
    /** The private question the text was typed for. The text may go there or be cleared, nothing else. */
    privateFor?: string;
  } | null>(null);
  // A bootstrap fallback is not evidence that a formerly listed main agent still exists.
  const owner = draftOwner && askTargets.find((t) =>
    t.sessionKey === draftOwner.target.sessionKey && (!t.initial || draftOwner.target.initial));
  const ownerMissing = Boolean(draftOwner && !owner);
  const askTarget: AskTarget | null = useMemo(() => {
    if (draftOwner) return owner ?? draftOwner.target;
    if (askTargets.length === 0) return null;
    return (
      askTargets.find((t) => t.sessionKey === selectedAskKey) ??
      askTargets.find((t) => t.sessionKey === leadPromptKey) ??
      (leadPromptAgent ? askTargets.find((t) => t.agentId === leadPromptAgent) : undefined) ??
      askTargets[0]
    );
  }, [askTargets, selectedAskKey, leadPromptKey, leadPromptAgent, draftOwner, owner]);

  // The box's text lives here, so it survives the box moving between the all-clear card and the
  // dock. While it holds text its recipient holds too: typing pins the agent it was written for, so
  // a lead question that changes or ends cannot hand a half-typed message to another agent.
  const [askDraft, setAskDraftText] = useState('');
  // What the box holds now, for a send answered after the box has moved: the box that sent it is
  // gone by then and must not clear text typed into the one that took its place.
  const askDraftRef = useRef(askDraft);
  useLayoutEffect(() => {
    askDraftRef.current = askDraft;
  }, [askDraft]);
  const readAskDraft = useCallback(() => askDraftRef.current, []);
  const pinnedByDraft = useRef(false);
  const replyToRef = useRef(new Map<string, string>());
  const pickAskTarget = useCallback((sessionKey: string) => {
    const target = askTargets.find((t) => t.sessionKey === sessionKey);
    if (!target) return;
    if (askDraftRef.current.trim()) {
      const promptId = replyToRef.current.get(sessionKey);
      const asked = asksPrivately(questionsRef.current, promptId) ? promptId : undefined;
      setDraftOwner((prev) => ({ target, promptId, privateFor: prev?.privateFor ?? asked }));
    }
    pinnedByDraft.current = false;
    setSelectedAskKey(sessionKey);
  }, [askTargets]);
  const askDraftStateRef = useRef({ selectedAskKey, askTarget });
  const setAskDraft = useCallback((text: string) => {
    setAskDraftText(text);
    const { selectedAskKey: curSelected, askTarget: curTarget } = askDraftStateRef.current;
    if (!text.trim()) setDraftOwner(null);
    else if (curTarget) {
      const promptId = replyToRef.current.get(curTarget.sessionKey);
      const asked = asksPrivately(questionsRef.current, promptId) ? promptId : undefined;
      // A draft can be older than the question: what is typed while a private one waits belongs to it.
      setDraftOwner((prev) => {
        if (prev && (prev.privateFor || !asked)) return prev;
        return { ...(prev ?? { target: curTarget, promptId }), privateFor: asked };
      });
    }
    if (text.trim() && !curSelected && curTarget) {
      pinnedByDraft.current = true;
      setSelectedAskKey(curTarget.sessionKey);
    } else if (!text.trim() && pinnedByDraft.current) {
      pinnedByDraft.current = false;
      setSelectedAskKey('');
    }
  }, []);
  // Typed text goes into a question only while it waits on the board: pending, not parked in Later
  // and not on its way out. The label says so on both layouts ("Reply to" rather than "Ask").
  // The first such question per session is the one the label speaks for, and the text goes to it,
  // even when an older one of that session sits parked.
  const canResolveQuestions = questions?.canResolve !== false;
  const replyTo = useMemo(() => {
    const map = new Map<string, string>();
    if (canResolveQuestions) {
      for (const p of actionableQuestions) {
        for (const key of promptSessions(p)) {
          if (!map.has(key)) map.set(key, p.id);
        }
      }
    }
    return map;
  }, [canResolveQuestions, actionableQuestions]);
  const hasQuestions = Boolean(questions);
  const routeAsk = useMemo(
    () =>
      hasQuestions
        ? (key: string, text: string) => {
            const promptId = replyToRef.current.get(key);
            return Boolean(promptId && questionsRef.current?.routeComposerMessage(key, text, promptId));
          }
        : undefined,
    [hasQuestions],
  );
  const askPromptId = askTarget ? replyTo.get(askTarget.sessionKey) : undefined;
  const askReplying = Boolean(askPromptId);
  const questionChanged = Boolean(draftOwner?.promptId && draftOwner.promptId !== askPromptId);
  const privateDraft = Boolean(draftOwner?.privateFor && draftOwner.privateFor !== askPromptId);
  const questionBusy = Boolean(askPromptId && questions?.state.submitting[askPromptId]);

  const baseViewOf = useCallback((item: AttentionItem): Omit<ItemView, 'isNew'> => {
    const nameOf = (agentId: string) => {
      const known = agentNames.get(agentId);
      return known && !isPlaceholderIdentityName(known) ? known : agentId;
    };
    const { note } = item.detail;
    return {
      reason: reasonFor(item, now),
      ownerName: item.ownerId ? nameOf(item.ownerId) : undefined,
      hue: item.ownerId ? hueFor(item.ownerId) : undefined,
      ...(note ? { note: noteLine(nameOf(note.by), note.at, now) } : {}),
    };
  }, [agentNames, hueFor, now]);
  const baseViewByKey = useMemo(() => {
    const map = new Map<string, Omit<ItemView, 'isNew'>>();
    for (const list of [brief.decide, brief.blocked, brief.finished, brief.seen.blocked, brief.seen.finished]) {
      for (const item of list) {
        if (!map.has(item.key)) map.set(item.key, baseViewOf(item));
      }
    }
    return map;
  }, [brief, baseViewOf]);
  const viewOf = (item: AttentionItem, newKeys?: ReadonlySet<string>): ItemView => ({
    ...(baseViewByKey.get(item.key) ?? baseViewOf(item)),
    isNew: !hideNew && Boolean(newKeys?.has(item.key)),
  });

  const [announcement, setAnnouncement] = useState('');
  const announce = useCallback((text: string) => setAnnouncement((prev) => nextAnnouncement(prev, text)), []);

  const rootRef = useRef<HTMLDivElement>(null);
  const registry = useRef(new Map<string, CommandHandler>());
  const register = useCallback((key: string, handler: CommandHandler) => {
    registry.current.set(key, handler);
    return () => {
      if (registry.current.get(key) === handler) registry.current.delete(key);
    };
  }, []);
  const focusRequest = useRef<{ key?: string; leaving?: string; before?: string[]; fallback: string[] } | null>(null);
  // Where focus last was: its item, its place among the work items (-1 outside them) and among all items.
  const lastNav = useRef<{ key: string; index: number; at: number } | null>(null);
  const [plateCommitted, setPlateCommitted] = useState<ReadonlySet<string>>(() => new Set());
  const dropPlateCommit = useCallback((key: string) => {
    setPlateCommitted((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const reloadApprovals = approvals.reload;
  const forgetApproval = approvals.forget;
  useEffect(() => {
    deferred.setEvents({
      onSent: (entry, items) => {
        dropPlateCommit(entry.key);
        if (entry.action === 'later') return;
        const answeredApprovals = items.filter((item) => item.kind === 'approval');
        for (const item of answeredApprovals) forgetApproval(item.sourceId);
        if (answeredApprovals.length > 0) reloadApprovals();
        if (answeredApprovals.length < items.length) refresh();
      },
      onFailed: (entry, error) => {
        dropPlateCommit(entry.key);
        announce(`${error.replace(/^(Could not [^:]+):/, `$1 ‘${entry.item.title}’:`)}`);
        if (entry.action !== 'later') refresh();
      },
    });
  }, [deferred, forgetApproval, reloadApprovals, refresh, announce, dropPlateCommit]);

  // What is left to act on, for the announcement after an action: questions count too.
  const workItems = [
    ...actionable(failing),
    ...actionableQuestions.map((prompt) => questionAttentionItem(prompt, prompt.agentId)),
    ...actionable(decide),
  ];

  const commitStateRef = useRef({ plateKey, workItems, compact });
  const commitNow = useCallback((item: AttentionItem, action: ActionId, said?: string) => {
    const { plateKey: currentPlateKey, workItems: currentWorkItems, compact: isCompact } = commitStateRef.current;
    const spoken = said ?? receiptText(action, item.title);
    const root = rootRef.current;
    const current =
      document.activeElement instanceof Element
        ? document.activeElement.closest<HTMLElement>('[data-nav-key]')
        : null;
    setSinceDone(true);
    if (currentPlateKey === item.key) setPlateCommitted((prev) => new Set([...prev, item.key]));
    setPreferPlate(null);
    if (current && current.dataset.navKey !== item.key && current.dataset.navKey?.startsWith('slot:')) {
      focusRequest.current = { key: current.dataset.navKey, fallback: [] };
      announce(`${spoken}. Undo with u.`);
      return;
    }
    let nextKey: string | undefined;
    if (!isCompact) {
      const keys = navKeysIn(root, '[data-nav-group="work"]');
      const index = keys.indexOf(item.key);
      nextKey = index >= 0 ? keys.slice(index + 1)[0] : undefined;
      focusRequest.current = { key: nextKey, fallback: ['attention-needs-you', 'attention-headline'] };
    }
    const left = currentWorkItems.filter(
      (other) => other.key !== item.key && deferred.pendingOf(other.key)?.key !== item.key,
    );
    const next = nextKey ? left.find((other) => other.key === nextKey) : left[0];
    const rest = next
      ? `${left.length} left, next: ${kindWord(next)}, ${next.title}.`
      : 'Nothing else waiting.';
    announce(`${spoken}. ${rest}`);
  }, [announce, deferred]);

  // Later snoozing
  const [laterMenu] = useState(() => createLaterMenuStore());
  const laterOpsRef = useRef({ stampOf: board.stampOf });
  const parkLater = useCallback((item: AttentionItem, choice: LaterChoice, customStamp?: number) => {
    const actionNow = Date.now();
    const { stampOf } = laterOpsRef.current;
    const request = laterRequest(laterKeyOf(item), choice, actionNow, customStamp ?? stampOf(item));
    const receipt = laterReceipt(request, actionNow);
    if (!deferred.commit(item, 'later', undefined, { later: request, receipt })) return;
    commitNow(item, 'later', `${receipt}: ‘${item.title}’`);
  }, [deferred, commitNow]);
  // Dismiss: the item leaves Needs you for the Dismissed lines of the Later group, where Bring back
  // undoes it, and stays out until it is a new one (see dismissRequest). It goes out after the
  // Undo window like Later.
  const dismissItem = useCallback((item: AttentionItem) => {
    const request = dismissRequest(item);
    const receipt = `Dismissed ‘${item.title}’`;
    if (!deferred.commit(item, 'later', undefined, { later: request, receipt })) return;
    commitNow(item, 'later', receipt);
  }, [deferred, commitNow]);
  const laterFor = (item: AttentionItem): LaterControl => ({
    itemKey: item.key,
    open: false,
    setOpen: (open) => laterMenu.setOpen(item.key, open),
    choose: (choice) => parkLater(item, choice),
    now,
    dismiss: canDismiss(item) ? () => dismissItem(item) : undefined,
  });
  // Skip goes out after the Undo window, like every other action on the board.
  const skipQuestion = useCallback((prompt: QuestionPrompt, ownerId: string | undefined) => {
    const item = questionAttentionItem(prompt, ownerId);
    const receipt = receiptText('skip-question', item.title);
    if (!deferred.commit(item, 'skip-question', undefined, { receipt })) return;
    commitNow(item, 'skip-question', receipt);
  }, [deferred, commitNow]);
  const skipHandlers = useMemo(() => {
    const map = new Map<string, () => void>();
    for (const prompt of activeQuestions) {
      const ownerId =
        prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
      map.set(prompt.id, () => skipQuestion(prompt, ownerId));
    }
    return map;
  }, [activeQuestions, skipQuestion]);

  const allParkedItems = useMemo(
    () => [...parkedQuestionItems, ...board.later],
    [parkedQuestionItems, board.later],
  );

  const allParkedRef = useRef(allParkedItems);
  const bringBackLater = laterList.bringBack;
  const bringBack = useCallback((key: string) => {
    const parked = allParkedRef.current.find((entry) => entry.item.key === key);
    const woke = bringBackLater(parked?.entry.key ?? key);
    if (woke === null) {
      if (parked) announce(`Could not bring back ‘${parked.item.title}’ while offline.`);
      return;
    }
    if (typeof woke === 'number') setTick(woke);
    setRevealed((prev) => new Set([...prev, key]));
    focusRequest.current = { key, fallback: ['attention-needs-you', 'attention-headline'] };
    if (parked) announce(`‘${parked.item.title}’ is back.`);
  }, [bringBackLater, announce]);

  const approveAll = (fold: Fold, who: string) => {
    const action = foldAction(fold);
    const members = fold.items.filter((item) => !pendingOf(item));
    if (members.length === 0) return;
    const receipt = batchReceiptText(action, members.length, who);
    const group: AttentionItem = { ...members[0], key: fold.key, title: `${members.length} from ${who}` };
    if (!deferred.commit(group, action, undefined, { batch: { members, who }, receipt })) return;
    commitNow(group, action, receipt);
  };

  const swipeFor = (item: AttentionItem): SwipeConfig | undefined => {
    if (!compact) return undefined;
    const runPrimary = () => {
      registry.current.get(item.key)?.('primary');
    };
    const { primary } = actionsFor(item, kanbanEnabled);
    const commandHidden = !commandInSight(item);
    const right =
      item.kind === 'ask'
        ? { label: 'Reply', run: runPrimary }
        : primary && SWIPE_ACTIONS.has(primary)
          ? {
              label: commandHidden && !expandedStore.has(item.key) ? 'Show command' : ACTION_COPY[primary].label,
              run: runPrimary,
            }
          : null;
    return { right, left: { label: 'Later in 1 hour', run: () => parkLater(item, 'hour') } };
  };

  const onActionDone = useCallback((item: AttentionItem) => {
    if (item.kind === 'approval') reloadApprovals();
    else refresh();
  }, [reloadApprovals, refresh]);
  const actions = useMemo<AttentionActionsConfig>(
    () => ({
      kanbanEnabled,
      night,
      rpc: gateway.rpc,
      connected,
      deferred,
      onCommit: commitNow,
      onDone: onActionDone,
    }),
    [kanbanEnabled, night, gateway.rpc, connected, deferred, commitNow, onActionDone],
  );

  const onTodayCommit = useCallback(
    (item: AttentionItem, action: ActionId) => announce(`${receiptText(action, item.title)}. Undo with u.`),
    [announce],
  );
  const todayActions = useMemo<AttentionActionsConfig>(
    () => ({
      ...actions,
      onCommit: onTodayCommit,
    }),
    [actions, onTodayCommit],
  );

  // A reply goes to one of the listed chats, so it waits for the new connection's list as well.
  const connecting = connectionState === 'connecting' || connectionState === 'reconnecting' || sessionsStale;
  const nameOfSession = useCallback(
    (key: string) => {
      const id = getSessionAgentId(key);
      const name = id ? agentNames.get(id) : undefined;
      return name && !isPlaceholderIdentityName(name) ? name : id ?? undefined;
    },
    [agentNames],
  );
  const replies = useMemo<ReplyConfig>(
    () => ({
      store: replyStore,
      connected: connected && !sessionsStale,
      connecting,
      nameOf: nameOfSession,
    }),
    [replyStore, connected, sessionsStale, connecting, nameOfSession],
  );

  const mainName = askTargets[0]?.name;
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

  const markSeen = useCallback(
    (items: AttentionItem[]) => {
      setSinceDone(true);
      markSeenKeys(items.map((item) => item.key));
    },
    [markSeenKeys],
  );

  const toggleFoldKey = useCallback((key: string) => {
    expandedStore.toggle(key);
    setExpandedSync((v) => v + 1);
  }, [expandedStore]);
  const summaryLookupRef = useRef({
    baseSummaryKeySet: new Set<string>(),
    summaries: {} as Record<string, ThreadSummary>,
    askedSummaries: new Set<string>() as ReadonlySet<string>,
    isOnline: true,
  });
  const readSummary = useCallback((sessionKey: string) => {
    const cur = summaryLookupRef.current;
    const summary = cur.summaries[sessionKey];
    return { summary, awaited: cur.isOnline && summaryAwaited(summary, cur.askedSummaries.has(sessionKey)) };
  }, []);
  const toggle = useCallback((item: AttentionItem) => {
    const opened = expandedStore.toggle(item.key);
    const needsSync = !commandInSight(item);
    const needsSummary =
      opened && Boolean(item.detail.sessionKey && !summaryLookupRef.current.baseSummaryKeySet.has(item.detail.sessionKey));
    if (needsSync) {
      setExpandedSync((v) => v + 1);
    } else if (needsSummary) {
      startTransition(() => setExpandedSync((v) => v + 1));
    }
  }, [expandedStore]);
  const revealKeys = useCallback((keys: readonly string[]) => {
    if (expandedStore.addAll(keys)) setExpandedSync((v) => v + 1);
  }, [expandedStore]);

  const refreshStateRef = useRef({ polled, summaries, isOnline });
  const onRefresh = useCallback(() => {
    if (!refreshStateRef.current.isOnline) return;
    setGate({ armed: true, baseline: refreshStateRef.current.polled, awaitSessions: false });
    setStaleSummaries(refreshStateRef.current.summaries);
    setRefreshSignal((n) => n + 1);
    void refreshSessions?.();
    refresh();
    void questionsRef.current?.refresh();
  }, [refresh, refreshSessions]);

  useEffect(() => {
    newLook.current = () => {
      const nowMs = Date.now();
      setLastLook(readLastLook());
      setLookStart(nowMs);
      setTick(nowMs);
      setSinceDone(false);
      setGate({ armed: true, baseline: polled, awaitSessions: false });
      setStaleSummaries(summaries);
      setResumeSignal((n) => n + 1);
      refresh();
      void questions?.refresh();
    };
  });

  const boardAllClear = extraCount === 0 && !nativeUnknown && brief.allClear && activeQuestions.length === 0 && !chatSummariesError;
  const allClear = boardAllClear && connected && isOnline;
  const disconnectedSince = connected ? null : link.lostAt;

  // When an `ask_user` prompt sits first in Needs you, it holds the one warm primary button;
  // StartHerePlate claims the warm surface for the top decision, or for the lead unseen failure
  // when there are no pending decisions (The One Warm Control Rule).
  const hasQuestionLead = actionableQuestions.length > 0;
  const plate =
    allClear || hasQuestionLead
      ? undefined
      : decide.find((item) => item.key === plateKey && !board.answered.has(item.key))
        ?? (decidePlateCandidates.length === 0 ? failing.find((item) => item.key === plateKey) : undefined);
  const isFailurePlate = Boolean(plate && failing.includes(plate));
  const remainingFailing = isFailurePlate ? failing.filter((item) => item !== plate) : failing;
  const rows = decide.filter((item) => item !== plate);
  const answeredRows = decide.filter((item) => board.answered.has(item.key));
  const seenFailing = failingItems(brief.seen.blocked);

  const markSeenItem = useCallback((item: AttentionItem) => markSeen([item]), [markSeen]);
  const markOneSeen = useCallback((item: AttentionItem) => {
    const before = compact ? undefined : navKeysIn(rootRef.current, '[data-nav-group="work"]');
    focusRequest.current = { leaving: item.key, before, fallback: ['attention-needs-you', 'attention-headline'] };
    markSeen([item]);
  }, [compact, markSeen]);
  const plateLater = plate
    ? isFailurePlate
      ? {
          ...laterFor(plate),
          dismiss: () => markOneSeen(plate),
          dismissLabel: 'Mark seen',
          dismissAriaLabel: `Mark ${plate.title} seen`,
        }
      : laterFor(plate)
    : undefined;

  // Summary requests for the plate and open rows. A question card shows none: `ask_user` is a tool
  // call, so its chat's summary still tells the turn before the question, not what it is about.
  const summaryEntries: string[] = [];
  for (const item of [
    plate,
    ...[...failing, ...rows, ...finishedItems, ...brief.seen.finished, ...seenFailing].filter((entry) =>
      expandedStore.has(entry.key),
    ),
  ]) {
    const key = item?.detail.sessionKey;
    if (key && !baseSummaryKeySet.has(key)) summaryEntries.push(`${key}@${item.updatedAt}`);
  }
  const nextItemSummaryId = [...new Set(summaryEntries)].slice(0, MAX_SUMMARY_KEYS).join('\n');
  useEffect(() => {
    startTransition(() => {
      setItemSummaryId((prev) => (prev === nextItemSummaryId ? prev : nextItemSummaryId));
    });
  }, [nextItemSummaryId]);
  const summaryOf = (item: AttentionItem) => (item.detail.sessionKey ? summaries[item.detail.sessionKey] : undefined);
  const summaryAwaitedOf = (item: AttentionItem) =>
    isOnline && item.detail.sessionKey
      ? summaryAwaited(summaries[item.detail.sessionKey], askedSummaries.has(item.detail.sessionKey))
      : false;

  // Keyboard triage
  const [navKey, setNavKey] = useState<string | null>(null);
  const [keyboardMode, setKeyboardMode] = useState(false);
  const keyboardModeRef = useRef(keyboardMode);
  const [helpOpen, setHelpOpen] = useState(false);
  const hintKey = keyboardMode && !compact ? navKey : null;
  const [composer] = useState(() =>
    createComposer((key) => {
      focusNavItem(document, key);
    }),
  );

  const undoStateRef = useRef({ plateCommitted, slotsBoard });
  useLayoutEffect(() => {
    askDraftStateRef.current = { selectedAskKey, askTarget };
    replyToRef.current = replyTo;
    commitStateRef.current = { plateKey, workItems, compact };
    laterOpsRef.current = { stampOf: board.stampOf };
    allParkedRef.current = allParkedItems;
    refreshStateRef.current = { polled, summaries, isOnline };
    summaryLookupRef.current = { baseSummaryKeySet, summaries, askedSummaries, isOnline };
    keyboardModeRef.current = keyboardMode;
    undoStateRef.current = { plateCommitted, slotsBoard };
  });
  const undo = useCallback((key?: string) => {
    const entry: PendingAction | null = deferred.undo(key);
    if (!entry) {
      if (key === undefined) announce('Nothing to undo.');
      return;
    }
    const { plateCommitted: committed, slotsBoard: slots } = undoStateRef.current;
    if (committed.has(entry.key)) {
      dropPlateCommit(entry.key);
      setPreferPlate(entry.key);
    }
    if (entry.action === 'request-changes' && entry.note) composer.setDraft(entry.key, 'note', entry.note);
    const matchingSlot = slots.groups
      .flatMap((g) => g.slots)
      .find((candidate) => candidate.stopItem?.key === entry.key);
    focusRequest.current = { key: matchingSlot ? slotNavKey(matchingSlot) : entry.key, fallback: [] };
    announce(`Undone. ‘${entry.item.title}’ is back.`);
  }, [deferred, announce, dropPlateCommit, composer]);

  const triage = useMemo<Triage>(() => ({ composer, laterMenu, expanded: expandedStore, readSummary, register, hintKey, undo }), [composer, laterMenu, expandedStore, readSummary, register, hintKey, undo]);

  const showNew = () => {
    if (heldCount === 0) return;
    setRevealed((prev) => new Set([...prev, ...held]));
    announce(heldCount === 1 ? 'Showing 1 new item.' : `Showing ${heldCount} new items.`);
  };

  // An idle agent's last turn, for the phone's Idle card
  const lastActiveOf = useCallback(
    (agent: IdleAgent) => {
      if (agent.open.type !== 'session') return 'Idle';
      const key = agent.open.key;
      const session = sessions.find((candidate) => getSessionKey(candidate) === key);
      const at = Math.max(session?.updatedAt ?? 0, session?.lastActivityAt ?? 0);
      if (!at) return 'Idle';
      const age = timeAgo(at, now);
      return age === 'now' ? 'Last active just now' : `Last active ${age} ago`;
    },
    [sessions, now],
  );

  // Steering an agent from SlotRack selects its main room in AskBox and focuses the composer
  const steerAgent = useCallback(
    (agentId: string) => {
      const candidate = askTargets.find((t) => t.agentId === agentId);
      if (!candidate) return;
      pickAskTarget(candidate.sessionKey);
      requestAnimationFrame(() => {
        rootRef.current?.querySelector<HTMLElement>('[data-ask-input]')?.focus();
      });
    },
    [askTargets, pickAskTarget],
  );
  const canSteer = useCallback((agentId: string) => askTargets.some((t) => t.agentId === agentId), [askTargets]);

  // Desk & phone navigation jumps (`g n`, `g s`, `g t`, and Command Palette `Go to Today`)
  const [todayOpen, setTodayOpen] = useState<{ section: TodaySection; n: number } | undefined>(undefined);
  const openToday = (section: TodaySection) => setTodayOpen((prev) => ({ section, n: (prev?.n ?? 0) + 1 }));
  // Phones show the whole board in one scroll too, so a jump scrolls there as on desktop.
  const jumpScope = (): HTMLElement | null => rootRef.current;

  const jumpTo = (next: AttentionSegment) => {
    const root = rootRef.current;
    if (!root) return;
    const behavior = scrollBehavior();
    if (next === 'now') {
      root.scrollTo?.({ top: 0, behavior });
      document.getElementById('attention-headline')?.focus({ preventScroll: true });
      return;
    }
    if (next === 'slots') {
      const slotsEl = document.getElementById('attention-slots-title');
      slotsEl?.scrollIntoView?.({ block: 'start', behavior });
      slotsEl?.focus({ preventScroll: true });
      return;
    }
    openToday('earlier');
    requestAnimationFrame(() => {
      const scope = rootRef.current;
      if (!scope) return;
      const target =
        document.getElementById('attention-completed') ??
        document.getElementById('today-earlier') ??
        document.getElementById('today-done');
      if (!target || !scope.contains(target)) return;
      target.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
      target.focus({ preventScroll: true });
    });
  };

  const jumpRef = useRef({ jumpTo });
  useEffect(() => {
    jumpRef.current = { jumpTo };
  });
  const seenJump = useRef(jumpNonce);
  useEffect(() => {
    if (!active || seenJump.current === jumpNonce) return;
    seenJump.current = jumpNonce;
    jumpRef.current.jumpTo(segment);
  }, [active, jumpNonce, segment]);

  useBoardKeys({
    active,
    nowShown: true,
    rootRef,
    handlers: {
      move: (delta) => {
        const root = rootRef.current;
        if (!root) return;
        const all = [...root.querySelectorAll<HTMLElement>('[data-nav-key]')].filter(
          (el) => !el.closest('.hidden'),
        );
        const work = all.filter((el) => el.closest('[data-nav-group="work"]'));
        const items = [...work, ...all.filter((el) => !work.includes(el))];
        if (items.length === 0) return;
        const current =
          document.activeElement instanceof Element
            ? document.activeElement.closest<HTMLElement>('[data-nav-key]')
            : null;
        const index = current ? items.indexOf(current) : -1;
        const next =
          index === -1
            ? delta === 1
              ? items[0]
              : items[items.length - 1]
            : items[Math.min(items.length - 1, Math.max(0, index + delta))];
        const key = next.dataset.navKey;
        if (key && focusNavItem(root, key)) {
          next.scrollIntoView?.({ block: 'nearest' });
        }
      },
      command: (command: ItemCommand) => {
        const current =
          document.activeElement instanceof Element
            ? document.activeElement.closest<HTMLElement>('[data-nav-key]')
            : null;
        const key = current?.dataset.navKey;
        if (!key) return false;
        const flag = command === 'open' && flags.find((row) => flagNavKey(row.key) === key);
        if (flag) {
          onOpen({ type: 'session', key: flag.key });
          return true;
        }
        return registry.current.get(key)?.(command) ?? false;
      },
      pickOption: (index, focusedKey) => {
        if (helpOpen || !questions) return false;
        const prompt = focusedKey
          ? actionableQuestions.find((p) => questionNavKey(p.id) === focusedKey)
          : actionableQuestions[0];
        if (!prompt) return false;
        const card = findNavItem(rootRef.current, questionNavKey(prompt.id));
        if (!card || card.hasAttribute('data-question-collapsed')) return false;
        const { state } = questions;
        if (state.submitting[prompt.id]) return false;
        const step = Math.min(state.steps[prompt.id] ?? 0, Math.max(0, prompt.questions.length - 1));
        const question = prompt.questions[step];
        const option = question?.options[index];
        if (!question || !option) return false;
        const value = optionValue(option);
        const wasChosen = state.drafts[prompt.id]?.[question.questionId]?.selected.includes(value);
        questions.toggleOption(prompt.id, question.questionId, value);
        if (!question.multiSelect && !wasChosen && step < prompt.questions.length - 1) {
          questions.setStep(prompt.id, step + 1);
        }
        return true;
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
      switchTo: (next) => jumpTo(next),
      usedKeyboard: () => {
        keyboardModeRef.current = true;
        setKeyboardMode(true);
        if (lastNav.current?.key) setNavKey(lastNav.current.key);
      },
    },
  });

  useLayoutEffect(() => {
    const request = focusRequest.current;
    const last = compact ? null : lastNav.current;
    if (!request && !last) return;
    const root = rootRef.current;
    if (!root) return;
    if (request) {
      focusRequest.current = null;
      if (request.key && focusNavItem(root, request.key)) return;
      if (request.leaving && request.before) {
        const currentWork = navKeysIn(root, '[data-nav-group="work"]');
        const after = request.before.slice(request.before.indexOf(request.leaving) + 1);
        const next = after.find((key) => currentWork.includes(key));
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
    const lost = !document.activeElement || document.activeElement === document.body;
    const kept = last && lost ? findNavItem(root, last.key) : null;
    const headless = kept && !kept.hasAttribute('data-nav-head') && !kept.querySelector('[data-nav-head]');
    if (last && lost && (!kept || headless)) {
      lastNav.current = null;
      const work = [...root.querySelectorAll<HTMLElement>('[data-nav-group="work"] [data-nav-key]')];
      if (!kept && last.index >= 0 && work.length > 0) {
        const next = work[Math.min(last.index, work.length - 1)];
        if (next.dataset.navKey) focusNavItem(root, next.dataset.navKey);
        return;
      }
      // A slot that left, or an item that stayed but lost what held the focus (a receipt whose Undo
      // window ended): the item now in its place, else the nearest one before it.
      const all = [...root.querySelectorAll<HTMLElement>('[data-nav-key]')].filter((el) => !el.closest('.hidden'));
      const from = kept ? all.indexOf(kept) + 1 : Math.min(last.at, all.length);
      const moved = [...all.slice(from), ...all.slice(0, kept ? from - 1 : from).reverse()].some(
        (el) => Boolean(el.dataset.navKey) && focusNavItem(root, el.dataset.navKey!),
      );
      // A headless item with nothing to move to is remembered until it leaves (focusing an item
      // records it afresh through focusin).
      if (!moved && kept) lastNav.current = last;
    }
  });

  useEffect(() => {
    if (compact) {
      lastNav.current = null;
      setNavKey(null);
      return;
    }
    const onFocusIn = (event: FocusEvent) => {
      const root = rootRef.current;
      const target = event.target instanceof Element ? event.target : null;
      if (!root || !target || !root.contains(target)) {
        lastNav.current = null;
        if (keyboardModeRef.current) setNavKey(null);
        return;
      }
      const item = target.closest<HTMLElement>('[data-nav-key]');
      const key = item?.dataset.navKey ?? null;
      if (keyboardModeRef.current) setNavKey(key);
      if (item && key) {
        const work = [...root.querySelectorAll<HTMLElement>('[data-nav-group="work"] [data-nav-key]')];
        const all = [...root.querySelectorAll<HTMLElement>('[data-nav-key]')].filter((el) => !el.closest('.hidden'));
        lastNav.current = { key, index: work.indexOf(item), at: Math.max(0, all.indexOf(item)) };
      } else {
        lastNav.current = null;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [compact]);

  const receiptFor = (entry: PendingAction, className?: string) => (
    <ReceiptLine
      key={`receipt:${entry.key}`}
      entry={entry}
      compact={compact}
      onUndo={undo}
      hints={keyboardMode && !compact}
      className={className}
    />
  );

  const renderRow = (
    item: AttentionItem,
    order: StableOrder | { newKeys: ReadonlySet<string> } | undefined,
    options: RowOptions = {},
  ) => {
    const entry = options.nav ? pendingOf(item) : undefined;
    if (entry) return receiptFor(entry, options.card ? PHONE_RECEIPT : undefined);
    return (
      <AttentionRow
        key={item.key}
        item={item}
        view={viewOf(item, order?.newKeys)}
        now={now}
        compact={compact}
        open={false}
        onToggle={toggle}
        onOpen={onOpen}
        onMarkSeen={options.seen ? (options.nav ? markOneSeen : markSeenItem) : undefined}
        markSeenPlacement={options.placement}
        actions={actions}
        replies={replies}
        summary={expandedStore.has(item.key) ? summaryOf(item) : undefined}
        summaryAwaited={expandedStore.has(item.key) && summaryAwaitedOf(item)}
        history={options.history}
        answered={board.answered.has(item.key)}
        nav={options.nav}
        later={options.later && !board.answered.has(item.key) ? laterFor(item) : undefined}
        swipe={options.swipe && !board.answered.has(item.key) ? swipeFor(item) : undefined}
        card={options.card}
      />
    );
  };

  const renderRows = (
    items: AttentionItem[],
    order: StableOrder | { newKeys: ReadonlySet<string> } | undefined,
    options: RowOptions = {},
  ) => (
    <div className={options.card ? 'flex flex-col gap-2' : compact ? 'flex flex-col' : 'flex flex-col gap-0.5'}>
      {items.map((item) => renderRow(item, order, options))}
    </div>
  );

  const agentName = useCallback((agentId: string) => {
    const name = agentNames.get(agentId);
    return name && !isPlaceholderIdentityName(name) ? name : agentId;
  }, [agentNames]);

  const renderDecideRows = (items: AttentionItem[], order: { newKeys: ReadonlySet<string> }) => {
    const rowOptions: RowOptions = { nav: true, later: true, swipe: true };
    // Phones: each waiting row is a card; a fold is one card with its items as rows inside it.
    const cardOptions: RowOptions = { ...rowOptions, card: compact };
    const canFold = (item: AttentionItem) => !pendingOf(item);
    const renderedBatches = new Set<string>();
    return (
      <div className={compact ? 'flex flex-col gap-2' : 'flex flex-col gap-0.5'}>
        {foldRows(items, canFold).map((row) => {
          if (row.type === 'item') {
            const entry = pendingOf(row.item);
            if (entry?.batch) {
              if (renderedBatches.has(entry.key)) return null;
              renderedBatches.add(entry.key);
              return receiptFor(entry, compact ? PHONE_RECEIPT : undefined);
            }
            return renderRow(row.item, order, cardOptions);
          }
          const { fold } = row;
          const who = agentName(fold.agentId);
          const action = foldAction(fold);
          const able =
            fold.items.every((item) => actionsFor(item, kanbanEnabled).primary === action) &&
            !(fold.kind === 'approval' && !connected) &&
            !deferred.pendingOf(fold.key);
          return (
            <FoldRow
              key={fold.key}
              fold={fold}
              who={who}
              hue={hueFor(fold.agentId)}
              compact={compact}
              card={compact}
              open={expandedStore.has(fold.key)}
              inSight={fold.items.every((item) => commandInSight(item) || expandedStore.has(item.key))}
              onToggle={() => toggleFoldKey(fold.key)}
              onReveal={() =>
                revealKeys(fold.items.filter((item) => !commandInSight(item)).map((item) => item.key))
              }
              onAll={able ? () => approveAll(fold, who) : undefined}
            >
              {fold.items.map((item) => renderRow(item, order, rowOptions))}
            </FoldRow>
          );
        })}
      </div>
    );
  };

  const laterGroup = (
    <LaterGroup items={allParkedItems} now={now} compact={compact} onBringBack={bringBack} />
  );

  const notes = (section: SectionId) => (
    <SectionNotes sources={boardSources} relevant={SECTION_SOURCES[section]} compact={compact} offline={!isOnline} />
  );

  const failingLive = actionable(failing);
  const decideLive = actionable(decide).filter((item) => !board.answered.has(item.key));
  const needsYouCount = extraCount + actionableQuestions.length + failingLive.length + decideLive.length;
  useEffect(() => {
    if (belowFoldReady || !compact || needsYouCount < 10) return;
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null || document.visibilityState === 'hidden') return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (document.visibilityState !== 'hidden') setBelowFoldReady(true);
      });
    };
    schedule();
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') schedule();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [belowFoldReady, compact, needsYouCount]);
  // Phones: with more than one thing waiting, the lead folds what it rests on behind Details.
  const crowded = needsYouCount > 1;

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

  const plateReceipts = [...rows, ...remainingFailing].filter((item) => pendingOf(item) && plateCommitted.has(item.key));
  const failingRows = remainingFailing.filter((item) => !plateReceipts.includes(item));
  const rowItems = rows.filter((item) => !plateReceipts.includes(item));

  const questionEntries = activeQuestions.map((prompt, index) => {
    const key = questionNavKey(prompt.id);
    const pending = deferred.pendingOf(key);
    if (pending) return receiptFor(pending, compact ? PHONE_RECEIPT : undefined);
    const ownerId =
      prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
    const who = ownerId ? agentName(ownerId) : 'Agent';
    const isFirstQuestion =
      actionableQuestions[0]?.id === prompt.id && index === activeQuestions.indexOf(actionableQuestions[0]);
    // The chat ask that yields to this session's prompts has its row on the first card of them.
    const chatAsk =
      replyTo.get(prompt.sessionKey ?? '') === prompt.id
        ? board.lanes.waiting.find(
            (item) => yieldsToPrompt(item, promptSessionKeys) && item.detail.sessionKey === prompt.sessionKey,
          )
        : undefined;
    return (
      <div key={key}>
        <AttentionQuestionCard
          prompt={prompt}
          questionsApi={questions!}
          held={questionsHeld}
          agentName={who}
          hue={ownerId ? hueFor(ownerId) : undefined}
          now={now}
          compact={compact}
          warmPrimary={isFirstQuestion}
          onSkip={skipHandlers.get(prompt.id)}
          onOpen={onOpen}
          folded={compact && crowded}
          jumpId={[`asks:${prompt.id}`, ...(chatAsk ? [`${chatAsk.source}:${chatAsk.sourceId}`] : [])].join(' ')}
        />
      </div>
    );
  });

  // The quiet state, the same on both layouts: nothing waits, fails or sits in its Undo window,
  // and every source answered. The card then says so, names who works and who is idle, and holds
  // the Ask box where new work starts; agents at work do not end it.
  const pendingQuestionCount = activeQuestions.filter(
    (prompt) => Boolean(deferred.pendingOf(questionNavKey(prompt.id))),
  ).length;
  const hasPendingReceipts =
    plateReceipts.length > 0 ||
    pendingQuestionCount > 0 ||
    failingRows.some((item) => Boolean(pendingOf(item))) ||
    rowItems.some((item) => Boolean(pendingOf(item)));
  const decisionsLive = extraCount + actionableQuestions.length + decideLive.length;
  const quietClear = !nativeUnknown && !plate && !hasPendingReceipts && decisionsLive === 0 && failingLive.length === 0 && connected && isOnline && sourcesAllLive(boardSources) && !chatSummariesError;
  const working = slotsBoard.groups.flatMap((group) => (group.agentId ? [{ agentId: group.agentId, name: group.name }] : []));
  const free = slotsBoard.idle;

  const names = (agents: ReadonlyArray<{ agentId: string; name: string }>) =>
    agents.flatMap((agent, index) => [
      ...(index === 0 ? [] : [index === agents.length - 1 ? ' and ' : ', ']),
      <span
        key={agent.agentId}
        className="font-display font-semibold name-hued"
        style={nameHueStyle(hueFor(agent.agentId))}
      >
        {agent.name}
      </span>,
    ]);
  const fleetSentence = (working.length > 0 || free.length > 0) && (
    <p className="m-0 text-[1rem] leading-[1.4] text-foreground [text-wrap:pretty]">
      {working.length > 0 && (
        <>
          {names(working)}
          {working.length > 1 ? ' are ' : ' is '}
          <span className="text-live-text">working</span>
          {'. '}
        </>
      )}
      {free.length > 0 && (
        <>
          {names(free)}
          {free.length > 1 ? ' are idle.' : ' is idle.'}
        </>
      )}
    </p>
  );

  // The quiet card's content, shared by the phone's card and the desktop's Needs you section:
  // nothing needs you, who is doing what, what next, then the Ask box and Give X work.
  const clearCardBody = (phone: boolean) => {
    const Heading = phone ? 'h2' : 'h3';
    return (
      <>
        <Heading
          id="attention-clear-title"
          className={cn(
            'm-0 font-semibold leading-tight text-foreground [text-wrap:balance]',
            phone ? 'text-[1.2rem]' : 'text-[1.067rem]',
          )}
        >
          Nothing needs you right now.
        </Heading>
        {phone ? fleetSentence : fleetSentence && <div className="max-w-[62ch]">{fleetSentence}</div>}
        <p className="m-0 mt-2 text-[1rem] text-foreground">What should happen next?</p>
        <AskBox
          config={replies}
          target={askTarget}
          targets={askTargets}
          ownerMissing={ownerMissing}
          questionChanged={questionChanged}
          privateDraft={privateDraft}
          questionBusy={questionBusy}
          onSelectTarget={pickAskTarget}
          onRouteQuestion={routeAsk}
          draft={askDraft}
          onDraftChange={setAskDraft}
          readDraft={readAskDraft}
          loading={sessionsLoading && connected}
          compact={phone}
          onOpen={onOpen}
          warm
          replying={askReplying}
        />
        {free.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {free.map((agent) => (
              <button
                key={agent.agentId}
                type="button"
                onClick={() => steerAgent(agent.agentId)}
                className={cn(OUTLINE_BUTTON, phone ? 'min-h-[44px]' : 'min-h-[var(--row-unit)]', 'gap-1 font-normal')}
              >
                {'Give '}
                <span className="font-display font-semibold name-hued" style={nameHueStyle(hueFor(agent.agentId))}>
                  {agent.name}
                </span>
                {' work'}
              </button>
            ))}
          </div>
        )}
      </>
    );
  };

  // The Ask box moves between the quiet card and the dock as the board quiets or fills. Typing
  // carries over (the draft lives here); on desktop so does focus, or keys meant for the box would
  // reach the board's shortcuts once it has moved.
  const askFocused = typeof document !== 'undefined' && Boolean(document.activeElement?.hasAttribute('data-ask-input'));
  const askPlaceRef = useRef(quietClear);
  useLayoutEffect(() => {
    if (askPlaceRef.current === quietClear) return;
    askPlaceRef.current = quietClear;
    if (!desk || !askFocused) return;
    const box = rootRef.current?.querySelector<HTMLTextAreaElement>('[data-ask-input]');
    if (!box || box === document.activeElement) return;
    box.focus({ preventScroll: true });
    box.setSelectionRange(box.value.length, box.value.length);
  }, [quietClear, askFocused, desk]);

  const needsYouHeaderAside = (
    <span className="flex shrink-0 items-center gap-2.5">
      {failingLive.length > 1 && (
        <button
          type="button"
          onClick={() => {
            setSinceDone(true);
            markSeen(failingLive);
          }}
          className={cn(variantClass('text', compact), 'text-[0.8rem]')}
        >
          Mark all seen
        </button>
      )}
      <span data-testid="attention-pill-slot" className="flex shrink-0 items-center">
        {pill}
      </span>
    </span>
  );

  const allClearBlock = (
    <section aria-label="Nothing needs you" className="plate flex flex-col gap-1.5 px-3.5 py-3">
      <p className="m-0 text-[1rem] text-foreground">Nothing needs you.</p>
      <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
      {answeredRows.length > 0 && renderRows(answeredRows, undefined, { nav: true })}
      {laterGroup}
    </section>
  );

  // On desktop the quiet card stands where the small box stood, holding what that box held under
  // its own content: seen failures, answered rows, and the Later fold.
  const hasClearFoot = seenFailing.length > 0 || answeredRows.length > 0 || allParkedItems.length > 0;
  const deskClearCard = (
    <section
      aria-labelledby="attention-clear-title"
      data-testid="attention-clear"
      className="plate flex min-w-0 flex-col gap-2.5 px-4 pb-4 pt-3.5"
    >
      {clearCardBody(false)}
      {hasClearFoot && (
        <div className="mt-1 flex flex-col gap-1.5 border-t border-border/70 pt-2.5">
          <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
          {answeredRows.length > 0 && renderRows(answeredRows, undefined, { nav: true })}
          {laterGroup}
        </div>
      )}
    </section>
  );

  const renderFailingRows = () =>
    failingRows.length > 0 &&
    renderRows(failingRows, blocked, {
      seen: true,
      placement: compact ? 'detail' : 'row',
      nav: true,
      later: true,
      swipe: true,
    });

  const unreadReplies = active && night && replyMarkers?.size ? (
    <NightReplies now={now} onOpen={onOpen} nameOf={nameOfSession} hueFor={hueFor}
      prompts={promptSessionKeys} decisions={otherDecisions} answered={board.answered} />
  ) : null;

  const needsYouSection = (
    <Section
      id="attention-needs-you"
      title="Needs you"
      count={needsYouCount}
      compact={compact}
      hideHeader={!desk}
      aside={desk ? needsYouHeaderAside : undefined}
    >
      {notes('needs-you')}
      {desk && quietClear ? (
        deskClearCard
      ) : allClear ? (
        allClearBlock
      ) : (
        <>
          <div data-nav-group="work" className="flex flex-col gap-2">
            {questionEntries}
            {nativeCards}
            {!isFailurePlate && renderFailingRows()}
            {plateReceipts.length > 0 && (
              <div className="flex flex-col">{plateReceipts.map((item) => receiptFor(pendingOf(item)!))}</div>
            )}
            {plate && (
              <div className={compact ? 'px-3' : undefined}>
                <StartHerePlate
                  key={plate.key}
                  item={plate}
                  view={viewOf(plate, isFailurePlate ? blocked.newKeys : decideNew)}
                  compact={compact}
                  onOpen={onOpen}
                  actions={actions}
                  replies={replies}
                  summary={summaryOf(plate)}
                  summaryAwaited={summaryAwaitedOf(plate)}
                  later={plateLater}
                />
              </div>
            )}
            {isFailurePlate && renderFailingRows()}
            {rowItems.length > 0 && renderDecideRows(rowItems, { newKeys: decideNew })}
          </div>
          {!nativeUnknown && extraCount === 0 && activeQuestions.length === 0 && failing.length === 0 && decide.length === 0 && (
            <EmptyLine compact={compact} hidden={hasNotes(boardSources, 'needs-you')}>
              Nothing waits on you.
            </EmptyLine>
          )}
          <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
          {laterGroup}
        </>
      )}
    </Section>
  );

  const sinceClock = formatClock(brief.since);
  const sinceSection = (done?: Pick<TodayParts, 'doneTaskIds' | 'doneCronIds'>) => {
    const listed = (item: AttentionItem) =>
      Boolean(done) &&
      ((item.source === 'tasks' && done!.doneTaskIds.has(item.sourceId)) ||
        (item.source === 'crons' && done!.doneCronIds.has(item.sourceId)));
    const items = finishedItems.filter((item) => !listed(item));
    const count = items.length;
    if (done && count === 0 && brief.seen.finished.length === 0 && !hasNotes(boardSources, 'finished')) {
      return null;
    }
    return (
      <section aria-labelledby="attention-since" className="attention-rail-column flex min-w-0 flex-col gap-2">
        <div
          className={cn(
            'flex flex-wrap items-center gap-x-3 border-b border-border',
            compact ? 'min-h-[2.933rem] px-4' : 'min-h-7',
          )}
        >
          <h2 id="attention-since" title={`Since ${sinceClock}`} className="m-0 text-[0.867rem] font-semibold text-foreground">
            Since you looked
          </h2>
          {count > 0 ? (
            <button
              type="button"
              aria-expanded={sinceOpen}
              aria-controls="attention-since-list"
              onClick={() => setSinceOpen((value) => !value)}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1 text-[0.8rem] text-muted-foreground hover:text-foreground',
                compact && 'min-h-[2.933rem]',
              )}
            >
              <span className="font-mono tabular text-foreground">{count}</span>
              {' finished'}
              <ChevronRight
                size={14}
                aria-hidden="true"
                className={cn('shrink-0 transition-transform duration-[120ms] ease-[var(--switch-ease)]', sinceOpen && 'rotate-90')}
              />
            </button>
          ) : (
            <span className="text-[0.8rem] text-muted-foreground">
              {hasNotes(boardSources, 'finished') ? '' : 'Nothing new'}
            </span>
          )}
          <span className="flex-1" />
          {count > 0 && (
            <button
              type="button"
              onClick={() => {
                setSinceDone(true);
                markSeen(items);
              }}
              className={cn(variantClass('text', compact), 'text-[0.8rem]')}
            >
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
        <SeenLine
          items={brief.seen.finished}
          compact={compact}
          render={(seenItems) => renderRows(seenItems, undefined, { history: true })}
        />
      </section>
    );
  };

  // Counts for headline, Phone header, and TopBar fleet readout match the rendered Needs you queue
  // (excluding held arrivals behind the "N new · Show" pill until shown).
  const counts = {
    failing: failingLive.length,
    waiting: decisionsLive,
    working: slotsBoard.slotCount,
  };
  const workingWord = 'working';
  const headlineAllClear =
    boardAllClear ||
    (!nativeUnknown && sourcesAllLive(boardSources) && counts.failing === 0 && counts.waiting === 0 && counts.working === 0);
  // A dismissed item is not coming back by itself, so the headline does not count it as later.
  const laterCount = allParkedItems.filter((parked) => !isDismissal(parked.entry)).length;
  const { parts, text: headlineText, lead: headlineLead } = headlineFor(
    { ...counts, later: laterCount, workingWord },
    headlineAllClear,
    Object.values(boardSources).some((status) => status?.state === 'loading'),
  );

  const totalFleetAgents = Math.max(board.counts.agents, slotsBoard.agentCount + slotsBoard.idle.length);
  const fleet = active
    ? { total: totalFleetAgents, running: counts.working, waiting: counts.waiting, failed: counts.failing }
    : null;
  const fleetId = fleet ? `${fleet.total}:${fleet.running}:${fleet.waiting}:${fleet.failed}` : '';
  // Opened while the line is down, the Desk has read next to nothing of its own.
  const [everConnected, setEverConnected] = useState(connected);
  if (connected && !everConnected) setEverConnected(true);
  useEffect(() => {
    // Until the approvals were read, the last counts stand.
    if (!fleetId || !native.ready || !everConnected) return;
    const [total, running, waitingCount, failed] = fleetId.split(':').map(Number);
    publishBoardFleet({ total, running, waiting: waitingCount, failed });
  }, [fleetId, native.ready, everConnected]);
  useEffect(() => {
    if (!active) return;
    return () => publishBoardFleet(null);
  }, [active]);

  // Granular live state for SlotRack
  const sessionTokens = useMemo(
    () =>
      new Map(
        sessions.map((session) => {
          const key = getSessionKey(session);
          return [key, (session.totalTokens ?? 0) + (streamedTokens?.[key] ?? 0)] as const;
        }),
      ),
    [sessions, streamedTokens],
  );
  const liveOf = useCallback(
    (sessionKey: string): LiveSlotWork | null => {
      if (isCronSessionKey(sessionKey) || isCronRunSessionKey(sessionKey)) return null;
      const status = agentStatus[sessionKey];
      if (!status || !isGranularLive(status)) return null;
      return { status, tokens: sessionTokens.get(sessionKey) ?? 0 };
    },
    [agentStatus, sessionTokens],
  );

  const slotsRackEl = desk ? (
    <SlotRack
      slotsBoard={slotsBoard}
      now={now}
      compact={compact}
      sessionsLoading={sessionsLoading && !outage}
      hasAgentError={hasNotes(boardSources, 'agents')}
      hueFor={hueFor}
      liveOf={liveOf}
      actions={actions}
      onOpen={onOpen}
      onSelectAskAgent={steerAgent}
      canSteer={canSteer}
    />
  ) : null;

  // Composed Since-you-looked line when returning from >= 30m away. Excludes arrivals still held
  // behind the "N new · Show" pill so every clause jumps to a visible row, and includes active
  // ask_user prompts that arrived while away (without duplicating sessions already covered by a
  // newly yielded chat ask).
  const sinceLine = useMemo(() => {
    if (compact || (!(!hideNew || sourcesReady)) || currentSinceDone) return null;
    const visibleSinceWaiting = board.lanes.waiting.filter(
      (item) =>
        !held.has(item.key) &&
        !isHidden(item) &&
        (!yieldsToPrompt(item, promptSessionKeys) || replyTo.has(item.detail.sessionKey ?? '')),
    );
    const cameWhileAway = (at: number) => currentLastLook !== null && at > currentLastLook && at <= now + 60_000;
    const coveredPromptSessions = new Set(
      visibleSinceWaiting
        .filter((item) => yieldsToPrompt(item, promptSessionKeys) && cameWhileAway(item.updatedAt))
        .map((item) => item.detail.sessionKey)
        .filter((key): key is string => Boolean(key)),
    );
    // One jump per room, just as when the room supplied an inferred ask.
    const sinceQuestions = actionableQuestions
      .filter((prompt) => {
        if (!cameWhileAway(prompt.createdAtMs)) return false;
        if (!prompt.sessionKey) return true;
        if (coveredPromptSessions.has(prompt.sessionKey)) return false;
        coveredPromptSessions.add(prompt.sessionKey);
        return true;
      })
      .map((prompt) => {
        const ownerId =
          prompt.agentId ?? (prompt.sessionKey ? getSessionAgentId(prompt.sessionKey) ?? undefined : undefined);
        return questionAttentionItem(prompt, ownerId);
      });
    return composeSinceLine({
      lastLook: currentLastLook,
      now,
      lookStart: currentLookStart,
      waiting: [...sinceQuestions, ...visibleSinceWaiting],
      failing: board.lanes.failing.filter((item) => !held.has(item.key) && !isHidden(item)),
      done: brief.finished,
      tasks: kanbanEnabled ? tasks : [],
      nameOf: agentName,
    });
  }, [
    compact,
    hideNew,
    sourcesReady,
    currentSinceDone,
    board,
    held,
    isHidden,
    promptSessionKeys,
    replyTo,
    currentLastLook,
    now,
    currentLookStart,
    actionableQuestions,
    brief.finished,
    kanbanEnabled,
    tasks,
    agentName,
  ]);

  const jumpToClause = (clause: SinceClause) => {
    const find = () => {
      const scope = jumpScope();
      if (!scope) return;
      const hits = [...scope.querySelectorAll<HTMLElement>('[data-jump]')].filter((el) =>
        (el.dataset.jump ?? '').split(' ').some((id) => clause.ids.includes(id)),
      );
      if (hits.length === 0) {
        announce('Those rows are no longer on the board.');
        return;
      }
      hits[0].scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
      for (const el of hits) {
        el.classList.add('attention-hit');
        window.setTimeout(() => el.classList.remove('attention-hit'), HIT_MS);
      }
      announce(`${clause.text}: ${hits.length === 1 ? '1 row' : `${hits.length} rows`}.`);
    };
    if (clause.lane !== 'done') {
      find();
      return;
    }
    setSinceOpen(true);
    // What finished sits under Tasks & Crons; a Chats filter would hide the rows the clause names.
    if (completedFilter === 'chats') setCompletedFilter('all');
    openToday('done');
    requestAnimationFrame(find);
  };

  const sinceEl = sinceLine && (
    <p
      data-testid="attention-since-line"
      className={cn(
        'm-0 max-w-[75ch] text-[1rem] leading-relaxed text-foreground [text-wrap:pretty]',
        compact && 'mt-1.5',
      )}
    >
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

  const headlineEl = (
    <h1
      id="attention-headline"
      data-testid="attention-headline"
      tabIndex={-1}
      aria-label={headlineText}
      className="m-0 min-w-0 flex-1 text-[1.2rem] font-semibold leading-tight text-foreground outline-none"
    >
      {parts.length > 0 ? (
        <DotRow
          items={[
            ...(headlineLead ? [{ key: 'lead', node: headlineLead }] : []),
            ...parts.map((part) => ({
              key: part.word,
              node: (
                <span className={cn(part.tone === 'quiet' && 'font-normal text-muted-foreground')}>
                  <span
                    className={cn(
                      'font-mono tabular',
                      part.tone === 'error'
                        ? 'text-destructive'
                        : part.tone === 'operator'
                          ? 'text-operator-text'
                          : part.tone === 'live'
                            ? 'text-live-text'
                            : 'text-muted-foreground',
                    )}
                  >
                    {part.n}
                  </span>
                  {` ${part.word}`}
                </span>
              ),
            })),
          ]}
        />
      ) : (
        headlineLead ?? headlineText
      )}
    </h1>
  );

  const handled = deferred.handled();
  const agentNotice = isOnline && connected && agentsUnavailable && (
    <div className="flex flex-wrap items-center gap-2 text-[0.867rem] text-foreground" role="status">
      <span>{agentsUnavailable}{sessionsUpdatedAt != null && `. Showing the list from ${new Date(sessionsUpdatedAt).toLocaleString()}.`}</span>
      <button type="button" className="shell-chip max-sm:min-h-11" onClick={onRefresh}>Retry</button>
    </div>
  );
  const refreshButton = (
    // The board stays on screen while its sources are read again, so the button itself shows the read is out
    <button
      type="button"
      onClick={onRefresh}
      disabled={!isOnline}
      aria-busy={(waiting && isOnline) || undefined}
      className={cn(
        'shell-chip shrink-0',
        compact && 'min-h-[2.933rem]!',
        (waiting || !isOnline) && 'opacity-60',
        !isOnline && 'cursor-not-allowed',
      )}
    >
      Refresh
    </button>
  );

  const toggleBriefHidden = () => {
    setBriefHidden((prev) => {
      const next = !prev;
      writeBriefHidden(next);
      return next;
    });
  };

  const helpRef = useRef<HTMLSpanElement>(null);
  const phoneHelpRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!helpOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (helpRef.current?.contains(target) || phoneHelpRef.current?.contains(target))) return;
      setHelpOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [helpOpen]);

  const helpButton = !compact && (
    <span ref={helpRef} className="relative shrink-0">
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
        <div data-owns-escape="" className="absolute right-0 top-full z-30 mt-2 w-[34rem] max-w-[calc(100vw-4rem)]">
          <ShortcutsPanel compact={compact} onClose={() => setHelpOpen(false)} />
        </div>
      )}
    </span>
  );

  const needsYouClear =
    sourcesAllLive(boardSources) &&
    needsYouCount === 0 &&
    connected;

  const askDock = (warm: boolean) => (
    <div className="attention-grid pointer-events-none sticky bottom-0 z-20 mt-auto">
      <div
        data-testid="attention-ask-dock"
        className={cn(
          'pointer-events-auto border-t border-border bg-card',
          compact ? 'px-3 pb-3 pt-2.5' : 'pb-4 pt-3',
        )}
      >
        <AskBox
          config={replies}
          target={askTarget}
          targets={askTargets}
          ownerMissing={ownerMissing}
          questionChanged={questionChanged}
          privateDraft={privateDraft}
          questionBusy={questionBusy}
          onSelectTarget={pickAskTarget}
          onRouteQuestion={routeAsk}
          draft={askDraft}
          onDraftChange={setAskDraft}
          readDraft={readAskDraft}
          loading={sessionsLoading && connected}
          compact={compact}
          onOpen={onOpen}
          warm={warm}
          // The box says when what is typed goes into that agent's waiting question.
          replying={askReplying}
        />
      </div>
    </div>
  );

  const handledList = handled.length > 0 && <HandledList receipts={handled} compact={compact} />;
  const awayHold = awayAtOpen && !currentSinceDone && (hideNew || !approvalsSettled || !asksSettled);

  const renderCompletedTrail = (today: TodayParts) => {
    const hasBoth = (today.doneCount ?? 0) > 0 && (today.earlierCount ?? 0) > 0;
    // The filter holds only while its control shows; when one side empties, everything shows again.
    const filter: CompletedFilter = hasBoth ? completedFilter : 'all';
    return (
      <div id="attention-completed" tabIndex={-1} className="flex min-w-0 scroll-mt-4 flex-col gap-4 outline-none">
        {hasBoth && (
          <div className={cn('flex items-center justify-end', compact && 'px-4')}>
            <div className="seg-track" role="group" aria-label="Completed filter">
              {(['all', 'tasks', 'chats'] as CompletedFilter[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={completedFilter === key}
                  data-active={completedFilter === key}
                  onClick={() => setCompletedFilter(key)}
                  className="shell-chip text-[0.8rem]!"
                >
                  {key === 'all' ? 'All' : key === 'tasks' ? 'Tasks & Crons' : 'Chats'}
                </button>
              ))}
            </div>
          </div>
        )}
        {filter !== 'chats' && today.done}
        {filter !== 'tasks' && today.earlier}
        {filter !== 'chats' && sinceSection(today)}
      </div>
    );
  };

  const dayBriefSourcesReady =
    boardSources.proposals.state !== 'loading'
    && (boardSources.approvals?.state !== 'loading' || !connected)
    && boardSources.asks?.state !== 'loading'
    && laterList.status.state !== 'loading';

  const todayCounts = useMemo(
    () => ({ failing: counts.failing, waiting: counts.waiting }),
    [counts.failing, counts.waiting],
  );
  const todayCronRuns = useMemo(
    () => ({ ...cronRuns, status: cronRuns.dayStatus }),
    [cronRuns],
  );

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
    counts: todayCounts,
    summaries,
    askedSummaries,
    cronRuns: todayCronRuns,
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
    actionableQuestions,
    sourcesReady: dayBriefSourcesReady,
    offline: !isOnline,
  };

  const renderDeskSwitchboard = (today: TodayParts) => {
    const hasBriefSlot = Boolean(sinceEl || !today.noParagraph);
    return (
      <>
        <header className="flex flex-col gap-2 border-b border-border/70 pb-3.5 pt-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            {headlineEl}
            {hasBriefSlot && (
              <button
                type="button"
                data-testid="attention-brief-toggle"
                aria-expanded={!briefHidden}
                onClick={toggleBriefHidden}
                className="shell-chip shrink-0 text-[0.8rem]"
              >
                {briefHidden ? 'Show day brief' : 'Hide day brief'}
              </button>
            )}
            {refreshButton}
            {helpButton}
          </div>

          {agentNotice}
          <SourceLine
            sources={boardSources}
            cronRuns={cronRuns.status}
            later={laterList.status}
            seen={seenStatus}
            summariesError={chatSummariesError}
            daySummaryError={today.daySummaryError}
            offline={!isOnline}
            compact={compact}
            onOpen={onOpen}
          />
          {!isOnline ? (
            <p className="cockpit-note m-0" role="status">
              Offline. Showing the last known state.
            </p>
          ) : disconnectedSince !== null ? (
            <p className="cockpit-note m-0" role="status">
              <Clocked text={`Not connected since ${formatClock(disconnectedSince)}. Showing the last known state.`} />
            </p>
          ) : null}

          {hasBriefSlot && !briefHidden && (
            <div data-testid="attention-day-slot" className="pt-0.5">
              {sinceEl || (awayHold && today.paragraphLoading ? null : today.paragraph)}
            </div>
          )}
        </header>

        <div data-testid="attention-desk" className="flex flex-1 flex-col pt-5">
          <div className="attention-grid flex-1 items-start pb-6">
            <div className="flex min-w-0 flex-col gap-7">
              {needsYouSection}
              {unreadReplies}
              {renderCompletedTrail(today)}
              {handledList}
            </div>
            {slotsRackEl}
          </div>
          {!quietClear && askDock(needsYouClear)}
        </div>
      </>
    );
  };

  // Phones: the whole board in one scroll, organized by the work. The date and the counts; the
  // lead item on the warm plate (or, when nothing waits or fails, the card where new work starts);
  // what else waits or fails as one card each with one button; Working slots per agent; Idle;
  // Done today. The box at the bottom answers the lead, or asks any agent.
  const renderPhoneBoard = (today: TodayParts) => {
    const leadIndex = actionableQuestions.length > 0 ? activeQuestions.indexOf(actionableQuestions[0]) : -1;
    const leadEl =
      leadIndex >= 0 ? (
        questionEntries[leadIndex]
      ) : plate ? (
        <StartHerePlate
          key={plate.key}
          item={plate}
          view={viewOf(plate, isFailurePlate ? blocked.newKeys : decideNew)}
          compact
          onOpen={onOpen}
          actions={actions}
          replies={replies}
          summary={summaryOf(plate)}
          summaryAwaited={summaryAwaitedOf(plate)}
          later={plateLater}
          folded={crowded}
        />
      ) : null;
    const otherQuestions = questionEntries.filter((_, index) => index !== leadIndex);
    const hasOthers = otherQuestions.length > 0 || failingRows.length > 0 || plateReceipts.length > 0 || rowItems.length > 0;
    const othersCount = Math.max(0, needsYouCount - extraCount - (leadEl ? 1 : 0));
    const onlyAnsweredOthers =
      otherQuestions.length === 0 &&
      failingRows.length === 0 &&
      plateReceipts.length === 0 &&
      rowItems.length > 0 &&
      rowItems.every((item) => board.answered.has(item.key));
    const othersTitle = onlyAnsweredOthers
      ? 'Answered'
      : leadEl
        ? isFailurePlate
          ? failingRows.length > 0
            ? 'Failing'
            : 'Also needs you'
          : 'Also needs you'
        : failingRows.length > 0
          ? 'Failing'
          : 'Waiting';
    const onlyPendingOthers =
      hasPendingReceipts &&
      otherQuestions.length === pendingQuestionCount &&
      failingRows.every((item) => Boolean(pendingOf(item))) &&
      rowItems.every((item) => Boolean(pendingOf(item)));
    const clear = !leadEl && quietClear;

    const clearCard = clear && (
      <section
        aria-labelledby="attention-clear-title"
        data-testid="attention-clear"
        className="attention-card mx-4 flex min-w-0 flex-col gap-2.5 px-3.5 pb-3.5 pt-4"
      >
        {clearCardBody(true)}
      </section>
    );

    const markAllSeen = failingLive.length > 1 && (
      <button
        type="button"
        onClick={() => {
          setSinceDone(true);
          markSeen(failingLive);
        }}
        className={cn(variantClass('text', true), 'text-[0.867rem]')}
      >
        Mark all seen
      </button>
    );

    const phoneActiveParts = [
      ...(counts.failing > 0 ? [{ key: 'failing', n: counts.failing, word: 'failing', tone: 'text-destructive', quiet: false }] : []),
      ...(counts.waiting > 0
        ? [{ key: 'waiting', n: counts.waiting, word: 'waiting on you', tone: 'text-operator-text', quiet: false }]
        : []),
      ...(slotsBoard.slotCount > 0
        ? [{ key: 'working', n: slotsBoard.slotCount, word: workingWord, tone: 'text-live-text', quiet: false }]
        : []),
      ...((today.doneCount ?? 0) > 0
        ? [{ key: 'done', n: today.doneCount ?? 0, word: 'done', tone: 'text-foreground', quiet: false }]
        : []),
    ];
    const phoneLead =
      phoneActiveParts.length === 0 && laterCount > 0 && headlineAllClear ? 'Nothing needs you now' : undefined;
    const phoneParts = [
      ...phoneActiveParts,
      ...(laterCount > 0 ? [{ key: 'later', n: laterCount, word: 'later', tone: 'text-muted-foreground', quiet: true }] : []),
    ];
    const phoneText =
      phoneParts.length > 0
        ? [phoneLead, ...phoneParts.map((part) => `${part.n} ${part.word}`)].filter(Boolean).join(' · ')
        : headlineText;

    return (
      <div data-testid="attention-phone" className="mx-auto flex w-full max-w-[40rem] flex-1 flex-col">
        <header className="flex flex-col gap-1 px-4 pb-1 pt-3">
          <div className="flex min-w-0 items-center gap-2">
            <p className="m-0 min-w-0 flex-1 truncate text-[0.867rem] font-medium leading-tight text-muted-foreground">
              {dayHeading(now)}
            </p>
            {pill}
            {refreshButton}
          </div>
          <h1
            id="attention-headline"
            data-testid="attention-headline"
            tabIndex={-1}
            aria-label={phoneText}
            className="m-0 min-w-0 text-[1.2rem] font-semibold leading-tight text-foreground outline-none"
          >
            {phoneParts.length > 0 ? (
              <DotRow
                items={[
                  ...(phoneLead ? [{ key: 'lead', node: phoneLead }] : []),
                  ...phoneParts.map((part) => ({
                    key: part.key,
                    node: (
                      <span className={cn(part.quiet && 'font-normal text-muted-foreground')}>
                        <span className={cn('font-mono tabular', part.tone)}>{part.n}</span>
                        {` ${part.word}`}
                      </span>
                    ),
                  })),
                ]}
              />
            ) : (
              headlineText
            )}
          </h1>
          {agentNotice}
          <SourceLine
            sources={boardSources}
            cronRuns={cronRuns.status}
            later={laterList.status}
            seen={seenStatus}
            summariesError={chatSummariesError}
            offline={!isOnline}
            compact={compact}
            onOpen={onOpen}
          />
          {!isOnline ? (
            <p className="cockpit-note m-0" role="status">
              Offline. Showing the last known state.
            </p>
          ) : disconnectedSince !== null ? (
            <p className="cockpit-note m-0" role="status">
              <Clocked text={`Not connected since ${formatClock(disconnectedSince)}. Showing the last known state.`} />
            </p>
          ) : null}
          {/* No Since line here: the cards below carry what is new, so the lead is the first thing. */}
        </header>
        {helpOpen && (
          <div ref={phoneHelpRef} data-owns-escape="" className="fixed inset-x-0 top-14 z-40 mx-auto max-h-[calc(100dvh-5rem)] max-w-[34rem] overflow-y-auto">
            <ShortcutsPanel compact={compact} onClose={() => setHelpOpen(false)} />
          </div>
        )}

        <div className="flex flex-1 flex-col gap-6 pb-5 pt-3">
          <Section
            id="attention-needs-you"
            title="Needs you"
            count={needsYouCount}
            compact={compact}
            hideHeader
          >
            {notes('needs-you')}
            <div data-nav-group="work" className="flex min-w-0 flex-col gap-5">
              {leadEl && <div className="px-4">{leadEl}</div>}
              {(extraCount > 0 || nativeFailed) && <div className="flex flex-col gap-2 px-4">{nativeCards}</div>}
              {clearCard}
              {hasOthers && (
                <div className="flex min-w-0 flex-col gap-2">
                  {!onlyPendingOthers && (
                    <PhoneHead
                      id="attention-waiting-title"
                      title={othersTitle}
                      count={othersCount > 0 ? othersCount : undefined}
                      aside={markAllSeen}
                    />
                  )}
                  <div className="flex min-w-0 flex-col gap-2 px-4">
                    {otherQuestions}
                    {failingRows.length > 0 &&
                      renderRows(failingRows, blocked, {
                        seen: true,
                        placement: 'detail',
                        nav: true,
                        later: true,
                        swipe: true,
                        card: true,
                      })}
                    {plateReceipts.map((item) => receiptFor(pendingOf(item)!, PHONE_RECEIPT))}
                    {rowItems.length > 0 && renderDecideRows(rowItems, { newKeys: decideNew })}
                  </div>
                </div>
              )}
            </div>
            {!nativeUnknown && extraCount === 0 && !leadEl && !clear && !hasOthers && (
              <EmptyLine compact={compact} hidden={hasNotes(boardSources, 'needs-you')}>
                Nothing waits on you.
              </EmptyLine>
            )}
            <SeenLine items={seenFailing} compact={compact} render={(items) => renderRows(items, undefined)} />
          </Section>

          {unreadReplies}
          {(belowFoldReady || needsYouCount < 10) && (
            <div className={cn('flex flex-col gap-6', needsYouCount >= 4 && '[content-visibility:auto] [contain-intrinsic-size:auto_420px]')}>
              <PhoneMotion
                slotsBoard={slotsBoard}
                now={now}
                sessionsLoading={sessionsLoading && !outage}
                hasAgentError={hasNotes(boardSources, 'agents')}
                hueFor={hueFor}
                liveOf={liveOf}
                actions={actions}
                onOpen={onOpen}
                showFree={!clear}
                lastActiveOf={lastActiveOf}
                onGiveWork={steerAgent}
              />

              {handledList}
              {renderCompletedTrail(today)}
              {laterGroup}
            </div>
          )}
        </div>
        {!clear && askDock(false)}
      </div>
    );
  };

  return (
    <div className="nerve-room-plate isolate flex h-full min-h-0 flex-col">
      <div
        ref={rootRef}
        data-night-desk={night || undefined}
        data-stale={night && (!connected || !isOnline) || undefined}
        className="nerve-room attention-board min-h-0 flex-1 overflow-y-auto overscroll-contain"
        data-compact={compact}
        onPointerDown={() => {
          lastNav.current = null;
          if (keyboardMode) setKeyboardMode(false);
        }}
      >
        <TriageProvider value={triage}>
          <div className={cn('mx-auto flex min-h-full w-full max-w-[1360px] flex-col', !compact && 'px-7')}>
            {desk ? (
              <TodayView {...todayProps} active={active} render={renderDeskSwitchboard} />
            ) : (
              <TodayView {...todayProps} active={active} summarize={false} render={renderPhoneBoard} />
            )}
            <div role="status" aria-live="polite" aria-atomic="true" data-testid="attention-announcer" className="sr-only">
              {announcement}
            </div>
          </div>
        </TriageProvider>
      </div>
    </div>
  );
}, areAttentionInnerPropsEqual);

function SourceLine({
  sources,
  cronRuns,
  later,
  seen,
  offline = false,
  summariesError = false,
  daySummaryError,
  compact,
  onOpen,
}: {
  sources: AttentionSources;
  cronRuns: SourceStatus;
  later?: SourceStatus;
  seen?: SourceStatus;
  offline?: boolean;
  summariesError?: boolean;
  daySummaryError?: string;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
}) {
  if (offline) return null;
  const unreadable = (['tasks', 'proposals', 'crons', 'approvals', 'asks'] as AttentionSource[])
    .map((source) => ({ source, status: statusOf(sources, source) }))
    .filter(({ status }) => status.state === 'error' && status.error !== NOT_CONNECTED);
  const named = unreadable.map(({ source, status }) => ({ name: SOURCE_NAMES[source], error: status.error?.trim() }));
  if (summariesError && !unreadable.some(({ source }) => source === 'asks')) {
    named.push({ name: SOURCE_NAMES.asks, error: undefined });
  }
  if (cronRuns.state === 'error' && sources.crons.state === 'live' && cronRuns.error !== NOT_CONNECTED) {
    named.push({ name: 'Cron runs', error: cronRuns.error?.trim() });
  }
  if (later?.state === 'error' && later.error !== NOT_CONNECTED) {
    named.push({ name: 'Later', error: later.error?.trim() });
  }
  if (seen?.state === 'error' && seen.error !== NOT_CONNECTED) {
    named.push({ name: 'Seen', error: seen.error?.trim() });
  }
  if (daySummaryError !== undefined) {
    named.push({ name: 'Day brief', error: daySummaryError.trim() || undefined });
  }
  const tasksOff = sources.tasks.state === 'off';
  if (named.length === 0 && !tasksOff) return null;
  const words = named.map(({ name, error }, index) => {
    const lead = index === 0 ? name : name.toLowerCase();
    return error ? `${lead} (${error})` : lead;
  });
  const sentence = named.length > 0 ? `${joinWords(words)} could not be read, so this may be incomplete.` : '';
  const panels = [
    ...new Set(
      unreadable
        .map(({ source }) => (source === 'crons' ? 'crons' : source === 'tasks' || source === 'proposals' ? 'tasks' : null))
        .filter((panel): panel is 'crons' | 'tasks' => panel !== null),
    ),
  ];
  if (named.some(({ name }) => name === 'Cron runs') && !panels.includes('crons')) panels.push('crons');
  return (
    <p
      data-testid="attention-source-line"
      className="m-0 flex max-w-[90ch] flex-wrap items-center gap-x-2 text-[0.8rem] leading-normal text-muted-foreground"
    >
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
  aside,
  compact,
  hideHeader = false,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  countLabel?: string;
  aside?: React.ReactNode;
  compact: boolean;
  hideHeader?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2.5">
      {hideHeader ? (
        <>
          <h2 id={id} tabIndex={-1} className="sr-only">
            {title}
          </h2>
          {count !== undefined && (
            <span data-testid={`${id}-count`} className="sr-only">
              {countLabel ? `${count} ${countLabel}` : count}
            </span>
          )}
        </>
      ) : (
        <div className={cn('flex flex-wrap items-center gap-x-2 border-b border-border', compact ? 'min-h-[2.933rem] px-4' : 'min-h-[var(--row-unit)]')}>
          <h2 id={id} tabIndex={-1} className="m-0 text-[0.867rem] font-semibold text-foreground outline-none">
            {title}
          </h2>
          {count !== undefined && (
            <span
              data-testid={`${id}-count`}
              className="font-mono text-[0.8rem] tabular text-muted-foreground"
            >
              {countLabel ? `${count} ${countLabel}` : count}
            </span>
          )}
          <span className="flex-1" />
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

function EmptyLine({ compact, hidden, children }: { compact: boolean; hidden: boolean; children: React.ReactNode }) {
  if (hidden) return null;
  return <p className={cn('m-0 text-[0.867rem] text-muted-foreground', compact && 'px-4')}>{children}</p>;
}

function hasNotes(sources: AttentionSources, section: SectionId): boolean {
  return SECTION_SOURCES[section].some((source) => {
    const status = statusOf(sources, source);
    if ((source === 'approvals' || source === 'asks') && status.state === 'off') return false;
    return status.state === 'loading' || status.state === 'error';
  });
}

function SectionNotes({
  sources,
  relevant,
  compact,
  offline = false,
}: {
  sources: AttentionSources;
  relevant: AttentionSource[];
  compact: boolean;
  offline?: boolean;
}) {
  if (offline) return null;
  const tasksOff = sources.tasks.state === 'off';
  const loading = relevant.filter(
    (source) => statusOf(sources, source).state === 'loading' && !(source === 'proposals' && tasksOff),
  );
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
          compact ? 'min-h-[2.933rem] px-4' : 'min-h-[var(--row-unit)]',
        )}
      >
        {`Seen (${items.length})`}
      </button>
      {open && render(items)}
    </div>
  );
}
