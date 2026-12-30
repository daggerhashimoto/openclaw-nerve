/**
 * ChatContext — Thin orchestrator that composes chat hooks
 *
 * Business logic is distributed across composable hooks:
 * - useChatMessages: message CRUD, dedup, history, infinite scroll
 * - useChatStreaming: stream rendering, processing stage, activity log
 * - useChatRecovery: recovery/retry, gap detection, generation guards
 * - useChatTTS: TTS playback, voice fallback, sound feedback
 *
 * This file handles:
 * - React context creation and provider
 * - Session-level state (isGenerating, showResetConfirm)
 * - Run state management (runsRef, activeRunIdRef, sequence tracking)
 * - Gateway event subscription (delegating to hook methods)
 * - Wiring hook outputs into the context value
 */
import { createContext, useContext, useCallback, useRef, useEffect, useLayoutEffect, useState, useMemo, type ReactNode } from 'react';
import { useIntervention, type Intervention } from '@/features/chat/useIntervention';
import { useGateway } from './GatewayContext';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { isDeletedChat } from '@/features/sessions/sessionDeletion';
import { replyExcerpt } from '@/features/sessions/replyMarkers';
import { useSessionContext } from './SessionContext';
import { useSettings } from './SettingsContext';
import { getSessionKey, type ChatEventPayload, type GatewayEvent, type RunRetry, type Session } from '@/types';
import {
  getRootAgentSessionKey,
  getSessionAgentId,
  isRootChildSession,
  isFrameOfRoom,
  isSubagentSessionKey,
  isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import {
  processChatMessages,
  buildUserMessage,
  sendChatMessage,
  historyRecordsSend,
  rowsHoldSendReply,
  canSendAgain,
  filesToSendAgain,
  sendAgainFromHistory,
  readRecordedPrompt,
  isNewestOutcome,
  nextWord,
  outcomeOfFinal,
  classifyCommittedRow,
  classifyStreamEvent,
  extractStreamDelta,
  joinStreamText,
  cleanStreamText,
  extractFinalMessage,
  extractFinalMessages,
  deriveProcessingStage,
  asAgentFrame,
  doubtRunning,
  describeToolResult,
  isActiveAgentState,
  getOrCreateRunState,
  hasSeqGap,
  pruneRunRegistry,
  resolveRunId,
  createFallbackRunId,
  updateHighestSeq,
  HeartbeatRuns,
  RunClocks,
  roomKeysForFrame,
  activeSessionStartedAt,
  extractLifecycleStartedAt,
  mergeActivity,
  stageOfRun,
  QUIET_RUN_POLL_MS,
  QUIET_RUN_READ_ROWS,
} from '@/features/chat/operations';
import { systemNotice } from '@/features/chat/types';
import { noteSendKey, reconcileComposerDelivery } from '@/features/chat/composerDrafts';
import { chatErrorText } from '@/features/chat/operations/chatError';
import { SESSIONS_STALE_MESSAGE } from '@/features/sessions/staleSessions';
import { isLostAnswer } from '@/lib/lostAnswer';
import { isSessionLive } from '@/lib/paneState';
import type { ImageAttachment, ChatMsg, OutgoingUploadPayload, SendResult } from '@/features/chat/types';
import type { LastWord, RecoveryReason, RetryResult, RunOutcome, RunReport, RunState, SentPrompt } from '@/features/chat/operations';
import { writable } from '@/features/chat/intervention';
import { carriesNoText, latestRetry, readRunRetry } from '@/lib/runRetry';

import { useChatMessages, markLiveFinal, mergeFinalMessages, patchThinkingDuration, HISTORY_LIMIT } from '@/hooks/useChatMessages';
import type { OlderHistoryStatus } from '@/hooks/useChatMessages';
import { useChatStreaming } from '@/hooks/useChatStreaming';
import { useChatRecovery } from '@/hooks/useChatRecovery';
import { useChatTTS } from '@/hooks/useChatTTS';

// ─── Exported types (consumed by features/chat components) ──────────────────────

/** Processing stages for enhanced thinking indicator */
export type ProcessingStage = 'thinking' | 'tool_use' | 'streaming' | null;

/** A single entry in the activity log */
export interface ActivityLogEntry {
  id: string;
  toolName: string;
  /** The call itself, as the tool rows name it (`reading src/App.tsx`). */
  description: string;
  /** What the call is for, in plain words, for the live line (`Reading App.tsx`). */
  explanation: string;
  startedAt: number;
  completedAt?: number;
  phase: 'running' | 'completed';
  /** Its arguments, for its step: the file it changed, the command it ran. */
  input?: Record<string, unknown>;
  /** The result said that the call failed. */
  failed?: true;
  /** The call whose script made this one. */
  parentId?: string;
  /** Frames were lost while it ran, so it may have ended since; a snapshot that lists it settles that. */
  unconfirmed?: true;
}

export interface ChatStreamState {
  html: string;
  /** The same words as Markdown, as the finished reply will have them. */
  text?: string;
  runId?: string;
  isRecovering?: boolean;
  recoveryReason?: RecoveryReason | null;
}

interface ChatContextValue {
  messages: ChatMsg[];
  isGenerating: boolean;
  stream: ChatStreamState;
  processingStage: ProcessingStage;
  /** When the run on screen last said anything itself; 0 before it did. */
  lastEventTimestamp: number;
  /** The run waits to ask a failing model again, until its next real frame. */
  retry?: RunRetry | null;
  /** When the run on screen started (epoch ms) while generating; else null */
  runStartedAt: number | null;
  lastHeartbeatAt: number | null;
  activityLog: ActivityLogEntry[];
  currentToolDescription: string | null;
  /** Sends to the chat this value was made for, also when another one is on screen by the time it is called. */
  handleSend: (text: string, images?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => Promise<SendResult | void>;
  handleAbort: () => Promise<void>;
  intervention?: Intervention;
  handleReset: () => void;
  loadHistory: (session?: string) => Promise<void>;
  /** Start reading a room's history before it opens (the pointer is on its row) */
  prefetchHistory: (sessionKey: string) => void;
  /** Load more (older) messages — returns true if there are still more to show */
  loadMore: () => boolean;
  /** Whether there are older messages available to load */
  hasMore: boolean;
  /** The way back to older messages: a page being read, a read that failed, the start reached */
  olderHistory: OlderHistoryStatus;
  /** Read the older page again after it failed */
  retryOlderHistory: () => void;
  /** Rows held above the visible window: a search looks in them too */
  rowsAbove: ChatMsg[];
  /** Read the next older page for a search; false when there is none */
  readOlderHistory: () => boolean;
  /** Widen the visible window so it starts at the held row `index` */
  showRowsFrom: (index: number) => void;
  /** Read the rest of a row history cut short ("Show more"); throws when the gateway cannot give it */
  showFullMessage: (row: ChatMsg) => Promise<void>;
  /** The reader has seen that loaded pages were dropped: stop saying so */
  dismissReloadedHistory: () => void;
  /** True once the current room's history has been fetched, so an empty room can say so */
  historyLoaded: boolean;
  /**
   * The message this tab sent last here failed and can be sent again as a new turn (see `canSendAgain`).
   * Null while anything runs, after a Stop, and while the gateway takes no message. `send` answers with
   * the names of the files that can no longer be had, and then nothing went out; `withoutMissing` sends
   * what is left. `refused` is what the gateway said to the last try.
   */
  failedTurn?: { sessionKey: string; key: string; refused?: string; send: (withoutMissing?: boolean) => Promise<RetryResult> } | null;
  /** Reset confirmation dialog state — rendered by the consumer, not the provider */
  showResetConfirm: boolean;
  confirmReset: () => Promise<void>;
  cancelReset: () => void;
}

/** The fields that change with each frame of the run on screen, held apart so the shell does not render with them. */
type ChatStreamFields = 'stream' | 'processingStage' | 'lastEventTimestamp' | 'retry' | 'activityLog' | 'currentToolDescription';
export type ChatStreamValue = Pick<ChatContextValue, ChatStreamFields>;
type ChatStateValue = Omit<ChatContextValue, ChatStreamFields>;

const ChatContext = createContext<ChatStateValue | null>(null);
const ChatStreamContext = createContext<ChatStreamValue | null>(null);

const TERMINAL_STREAM_EVENTS = new Set(['ignore', 'lifecycle_end', 'chat_final', 'chat_aborted', 'chat_error']);

/** Whether a frame on the open session shows a run going on it. */
function showsRunGoing(classified: NonNullable<ReturnType<typeof classifyStreamEvent>>): boolean {
  if (TERMINAL_STREAM_EVENTS.has(classified.type)) return false;
  if (classified.type === 'agent_state') {
    const state = classified.agentPayload?.state || classified.agentPayload?.agentState;
    return Boolean(state && isActiveAgentState(state));
  }
  return true;
}

const MAX_RESET_RUNS = 128;
const NO_SESSIONS: Session[] = [];
/** Rooms whose last message is kept with its files, for a turn that fails. */
const MAX_SENT_KEPT = 8;
/** Rooms whose last word is kept: every run that ends in any room is one, and a word is small. */
const MAX_WORDS_KEPT = 64;
const MOVED_ON: RetryResult = { ok: false, error: 'The chat has moved on.' };

export function ChatProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const { connectionState, rpc, subscribe, connectionEpoch, viewerEpoch, interventionAccess } = gateway;
  const { currentSession, sessions: listedSessions, sessionsStale = false, roster, finishOpeningHistory, noteReply, replyMarkers, markSessionRead, resetRunsRef: sessionResets } = useSessionContext();
  const { soundEnabled, speak } = useSettings();

  // This context acts on rows and takes run facts from them; it draws none. A row kept over a dropped
  // line may be out of date or another viewer's, so here there is no row until the new list is in.
  const sessions = sessionsStale ? NO_SESSIONS : listedSessions;

  // ─── Shared state ─────────────────────────────────────────────────────────
  const [isGenerating, setIsGenerating] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);

  // ─── Refs for stable callback references ──────────────────────────────────
  const currentSessionRef = useRef(currentSession);
  const sessionsRef = useRef(sessions);
  /** Runs whose gateway error is already on screen, so a repeated error frame shows once. */
  const noticedErrorRunsRef = useRef<Set<string>>(new Set());
  const isGeneratingRef = useRef(isGenerating);
  const soundEnabledRef = useRef(soundEnabled);
  const speakRef = useRef(speak);
  const connectionStateRef = useRef(connectionState);
  const sessionsStaleRef = useRef(sessionsStale);

  // Before paint: a Reset answer that lands right after a new list must not meet the old one.
  useLayoutEffect(() => {
    currentSessionRef.current = currentSession;
    sessionsRef.current = sessions;
    isGeneratingRef.current = isGenerating;
    soundEnabledRef.current = soundEnabled;
    speakRef.current = speak;
    connectionStateRef.current = connectionState;
    sessionsStaleRef.current = sessionsStale;
  }, [currentSession, sessions, isGenerating, soundEnabled, speak, connectionState, sessionsStale]);

  // ─── Run state management ─────────────────────────────────────────────────
  const runsRef = useRef<Map<string, RunState>>(new Map());
  const activeRunIdRef = useRef<string | null>(null);
  // The run whose lifecycle end arrived while it was on screen and not yet finalized.
  // A 2026.9 gateway sends that end just before the chat final, so the final has to
  // be recognised as this run's own even though no run is active any more.
  const endedRunIdRef = useRef<string | null>(null);
  // Bumped by every run frame on the open session and by every send: a history
  // read can report the run on screen over only if nothing ran after it went out.
  const runEpochRef = useRef(0);
  // Bumped by every reset of the open conversation: a read sent before one holds the conversation that is gone.
  const resetsRef = useRef(0);
  // Switching rooms clears runsRef. Late frames from a reset run can still arrive on this connection.
  const ownResets = useRef(new Map<string, string>());
  const resetRunsRef = sessionResets ?? ownResets;
  const getRunEpoch = useCallback(() => runEpochRef.current, []);
  const runOverRef = useRef<() => void>(() => {});
  const onRunOver = useCallback(() => runOverRef.current(), []);
  // A history read of the open room reports a run going on it (see restoreRun below).
  const runReadTokenRef = useRef<() => number>(() => 0);
  const getRunReadToken = useCallback(() => runReadTokenRef.current(), []);
  const runReportRef = useRef<(room: string, report: RunReport, token: number) => void>(() => {});
  const onRunReport = useCallback((room: string, report: RunReport, token: number) => runReportRef.current(room, report, token), []);
  // Tool calls whose result came, live or in a snapshot, on the open room's run, so a
  // snapshot taken before cannot show them running again.
  const completedToolsRef = useRef(new Map<string, number>());
  // Runs that ended on the open room, by every id their frames used: a read that
  // lands as one ends may still list it, under an id the chat frames did not use.
  const endedRunsRef = useRef(new Set<string>());
  // When the last frame of a run going on the open room arrived.
  const lastRunFrameAtRef = useRef(0);
  // The stage a restore set, while no live frame has set one since; a later
  // snapshot may replace it (a long read's snapshot comes trimmed).
  const restoredStageRef = useRef<ProcessingStage>(null);
  // The run whose thinking clock a restore started, from the run's start.
  const restoredThinkingRef = useRef<string | null>(null);
  // The run a restore put on screen, by the snapshot's id, and the other id its
  // chat frames took it over under, when they did.
  const restoredRunIdRef = useRef<string | null>(null);
  const restoredLiveIdRef = useRef<string | null>(null);
  const noteRunEnded = useCallback((runId: string | undefined) => {
    if (!runId) return;
    const ended = endedRunsRef.current;
    ended.add(runId);
    // A restored run its chat frames took over ends under its snapshot id too.
    if (runId === restoredLiveIdRef.current && restoredRunIdRef.current) ended.add(restoredRunIdRef.current);
    while (ended.size > 16) ended.delete(ended.values().next().value as string);
  }, []);
  // The last message sent from this tab in each room, with its files, until its run ends well.
  const sentRef = useRef(new Map<string, SentPrompt>());
  const [sentRevision, setSentRevision] = useState(0);
  // The last thing heard of each room: a message sent from here, or a run that ended, on screen or not.
  // The transcript may hold no trace of it, and may hold something newer.
  const lastWordRef = useRef(new Map<string, LastWord>());
  const putWord = useCallback((room: string, word: LastWord | undefined) => {
    const words = lastWordRef.current;
    words.delete(room);
    if (word) words.set(room, word);
    if (words.size > MAX_WORDS_KEPT) words.delete(words.keys().next().value as string);
  }, []);
  const noteWord = useCallback((room: string, key: string | null, outcome: RunOutcome) => {
    const sessionId = sessionsRef.current.find(row => getSessionKey(row) === room)?.sessionId;
    putWord(room, nextWord(lastWordRef.current.get(room), { key, outcome, at: Date.now(), ...(sessionId ? { sessionId } : {}) }));
  }, [putWord]);
  /** The end of a different or unidentified run supersedes any earlier offer, even one recovered
   * solely from history. Two consecutive errors may leave the same notice and no new message. */
  const noteRunOutcome = useCallback((room: string, runId: string | undefined, outcome: Exclude<RunOutcome, 'sent'>) => {
    // A run that has failed already is not stopped by a frame that says so late.
    const word = lastWordRef.current.get(room);
    if (outcome === 'stopped' && word?.outcome === 'failed' && word.key === (runId ?? null)) return;
    noteWord(room, runId ?? null, outcome);
    if (currentSessionRef.current === room) setSentRevision(revision => revision + 1);
    const sent = sentRef.current.get(room);
    if (!sent) return;
    if (outcome !== 'failed' && sent.key !== runId && !sent.failed) return;
    if (outcome === 'failed' && sent.key === runId) sentRef.current.set(room, { ...sent, failed: true, failedAt: Date.now() });
    else sentRef.current.delete(room);
  }, [noteWord]);
  // Stop was pressed in this tab for the run on screen.
  const stopPressedRef = useRef(false);
  const voiceSendSeqRef = useRef(0);
  const voiceRunRef = useRef<{ runId: string } | null>(null);
  const lastGatewaySeqRef = useRef<number | null>(null);
  const historyRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Heartbeats on the open session never show as a run; rows one commits wait until it is over.
  const [heartbeatRuns] = useState(() => new HeartbeatRuns());
  const heartbeatRowsPendingRef = useRef(false);
  // Active run start timestamps per session, preserved across session and view switches.
  const [runClocks] = useState(() => new RunClocks());
  // Newest heartbeat seen on the open session: from history or a live frame.
  const [lastHeartbeatAt, setLastHeartbeatAt] = useState<number | null>(null);

  /**
   * Resolve (and remember) the active run's start timestamp for `room` when
   * observed mid-flight without an authoritative `inFlightRun.startedAt`.
   */
  const observeRoomRunStart = useCallback((room: string, frameKey?: string, runId?: string | null): number => {
    const row = sessionsRef.current.find((s) => getSessionKey(s) === room);
    const sessionStartedAt = activeSessionStartedAt(row);
    if (sessionStartedAt !== null) {
      runClocks.noteSession(room, sessionStartedAt);
    }
    return runClocks.noteActiveForFrame(frameKey, room, Date.now(), runId ?? null);
  }, [runClocks]);

  // Seed run clocks from live sessions.list rows (e.g. a subagent spawned before
  // this tab observed its start frames), and upgrade the open room's clock if it
  // only had a mid-flight local observation.
  useEffect(() => {
    for (const session of sessions) {
      const key = getSessionKey(session);
      const startedAt = activeSessionStartedAt(session);
      if (!key || startedAt === null) continue;
      const prev = runClocks.get(key);
      const next = runClocks.noteSession(key, startedAt);
      if (
        next !== null
        && key === currentSessionRef.current
        && isGeneratingRef.current
        && (!prev || prev.startedAt !== next)
      ) {
        setRunStartedAt(next);
      }
    }
  }, [sessions, runClocks]);

  /** Keep the newest heartbeat time; an older read or frame never lowers it. */
  const recordHeartbeat = useCallback((at: number) => {
    setLastHeartbeatAt(prev => (prev == null || at > prev ? at : prev));
  }, []);

  const recordHistoryHeartbeat = useCallback((at: number | null) => {
    // A history window without a heartbeat is not evidence the session has none;
    // keep the last known value instead of clearing it.
    if (at == null) return;
    recordHeartbeat(at);
  }, [recordHeartbeat]);

  // ─── Compose hooks ────────────────────────────────────────────────────────
  const selectedRun = useCallback(() => activeRunIdRef.current ?? restoredRunIdRef.current, []);
  const unavailableRun = useCallback((id: string) =>
    endedRunsRef.current.has(id) || endedRunIdRef.current === id ||
    Boolean(runsRef.current.get(id)?.finalized) || heartbeatRuns.isHeartbeat(id), [heartbeatRuns]);
  const session = sessions.find(row => getSessionKey(row) === currentSession);
  const { historyRpc, intervention, track, stop: stopRun, clear: clearIntervention } =
    useIntervention(gateway, currentSession, session, selectedRun, isGenerating && !sessionsStale, unavailableRun, roster);
  const msgHook = useChatMessages({
    rpc: historyRpc,
    currentSessionRef,
    onLatestHeartbeat: recordHistoryHeartbeat,
    getRunReadToken,
    onRunReport,
  });
  const streamHook = useChatStreaming();
  const ttsHook = useChatTTS({ soundEnabled: soundEnabledRef, speak: speakRef });

  const recoveryHook = useChatRecovery({
    currentSessionRef,
    isGeneratingRef,
    activeRunIdRef,
    runsRef,
    getAllMessages: msgHook.getAllMessages,
    readTail: msgHook.readTail,
    stageRead: msgHook.stageRead,
    setStream: streamHook.setStream,
    onLatestHeartbeat: recordHistoryHeartbeat,
    getRunEpoch,
    onRunOver,
  });

  const {
    loadHistory,
    rememberBackgroundReply,
    getAllMessages,
    applyMessageWindow,
    readTail,
    readsApplied,
    stageRead,
  } = msgHook;
  // History loads on room entry and reconnect. A recorded send resolves only its own draft.
  const waitingInputs = intervention?.rows;
  useEffect(() => {
    reconcileComposerDelivery(currentSession, getAllMessages(), waitingInputs?.map(({ runId }) => runId));
  }, [currentSession, msgHook.messages, getAllMessages, waitingInputs]);
  const {
    triggerRecovery,
    clearDisconnectState,
    captureDisconnectState,
    wasGeneratingOnDisconnect,
    isRecoveryInFlight,
    isRecoveryPending,
    incrementGeneration,
    getGeneration,
  } = recoveryHook;
  const {
    lastEventTimestamp,
    setStream,
    setProcessingStage,
    setLastEventTimestamp,
    setLastFrameAt,
    setRetry,
    setActivityLog,
    addActivityEntry,
    completeActivityEntry,
    startThinking,
    rebindThinking,
    captureThinkingDuration,
    scheduleStreamingUpdate,
    clearStreamBuffer,
    getThinkingDuration,
    resetThinking,
    resetStreamState,
  } = streamHook;
  // Whether the run on screen has sent a frame here, and what the last read of a run that has not said of it.
  const heardRunRef = useRef(false);
  const readProgressRef = useRef('');
  const {
    playCompletionPing,
    scheduleCompletionPing,
    cancelPendingPing,
    resetTTSState,
    resetPlayedSounds,
    handleFinalTTS,
    handleCommittedTTS,
    clearVoiceMessage,
  } = ttsHook;

  // A run whose end and final never arrived (lost with a dropped connection)
  // comes down once a history read reports no run going on the session.
  const settleLostRun = useCallback(() => {
    const runId = activeRunIdRef.current;
    const run = runId ? runsRef.current.get(runId) : undefined;
    if (run) {
      run.finalized = true;
      run.bufferRaw = '';
      run.bufferText = '';
    }
    activeRunIdRef.current = null;
    endedRunIdRef.current = null;
    runClocks.clear(currentSessionRef.current);
    setIsGenerating(false);
    setRunStartedAt(null);
    setProcessingStage(null);
    setActivityLog([]);
    setLastEventTimestamp(0);
    clearStreamBuffer();
    resetThinking();
    pruneRunRegistry(runsRef.current, null);
    // A history refresh that snapshotted before this run's terminal reply must not
    // land after settlement and put the pre-final transcript back on screen.
    runEpochRef.current += 1;
    incrementGeneration();
  }, [runClocks, setProcessingStage, setActivityLog, setLastEventTimestamp, clearStreamBuffer, resetThinking, incrementGeneration]);
  useEffect(() => {
    runOverRef.current = settleLostRun;
  }, [settleLostRun]);

  // ─── A run going on a room as it opens ────────────────────────────────────
  // Stream fragments are not kept, so a room opened mid-run (come back to,
  // or loaded fresh) learns of its run from the history read: the gateway says
  // whether one is going and, on 2026.9+, sends what it streamed so far. This
  // puts that run on screen and never takes one down; recovery does that.
  const restoreRun = useCallback((room: string, report: RunReport, token: number) => {
    if (room !== currentSessionRef.current) return;
    // A run ended, a prompt went out or the room changed after the read was sent.
    if (token !== getGeneration()) return;
    if (report.active === false) {
      if (!isGeneratingRef.current && activeRunIdRef.current === null) {
        runClocks.clear(room);
      }
      return;
    }
    if (report.active !== true) return;
    const snapshot = report.run;
    // Heartbeats never show as a run.
    if (snapshot ? heartbeatRuns.isHeartbeat(snapshot.runId) : heartbeatRuns.running(room)) return;
    if (snapshot && (runsRef.current.get(snapshot.runId)?.finalized || endedRunsRef.current.has(snapshot.runId))) return;

    // An older read must not report over a run this one put back on screen.
    if (!isGeneratingRef.current) runEpochRef.current += 1;
    // A run no frame reaches here is heard of only through reads: one that brings something new is its last
    // word, and one that says the same again is not.
    const progress = snapshot ? [snapshot.runId, snapshot.text.length, snapshot.activity.length, snapshot.ended.size].join() : '';
    if (!isGeneratingRef.current || (!heardRunRef.current && progress !== readProgressRef.current)) setLastFrameAt(Date.now());
    readProgressRef.current = progress;
    // The snapshot drops a wait once anything followed it, but it can be older than a wait shown live.
    if (snapshot) setRetry(shown => snapshot.retry ? latestRetry(shown, snapshot.retry) : shown?.retryAt !== undefined && shown.retryAt > Date.now() ? shown : null);
    setIsGenerating(true);
    // Arms the stall watchdog, so a run no frame reaches is still read again.
    setLastEventTimestamp(Date.now());
    const stage = snapshot ? stageOfRun(snapshot) : 'thinking';
    const restoredBefore = restoredStageRef.current;
    restoredStageRef.current = stage;
    setProcessingStage(prev => (prev === null || prev === restoredBefore ? stage : prev));
    if (!snapshot) {
      const startedAt = observeRoomRunStart(room);
      setRunStartedAt(startedAt);
      return;
    }
    // A different run than the one restored before: the last one ended with no
    // frame to say so, and nothing of it carries over.
    const previousRun = restoredRunIdRef.current;
    const otherRun = previousRun !== null && previousRun !== snapshot.runId;
    // The earlier run's ids are noted as ended below, while they still name it.
    if (otherRun) {
      // A live run that was the earlier one, under either of its ids, ended too.
      const live = activeRunIdRef.current;
      if (live !== null && (live === previousRun || live === restoredLiveIdRef.current)) {
        const stale = runsRef.current.get(live);
        if (stale) {
          stale.finalized = true;
          stale.bufferRaw = '';
          stale.bufferText = '';
        }
        noteRunEnded(live);
        activeRunIdRef.current = null;
      }
      restoredLiveIdRef.current = null;
      completedToolsRef.current.clear();
      restoredThinkingRef.current = null;
      resetThinking();
      runClocks.clear(room);
      if (!activeRunIdRef.current) clearStreamBuffer();
    }
    restoredRunIdRef.current = snapshot.runId;
    let startedAt: number;
    if (snapshot.startedAt !== null) {
      startedAt = runClocks.noteSnapshot(room, snapshot.startedAt, snapshot.runId);
    } else {
      const row = sessionsRef.current.find((s) => getSessionKey(s) === room);
      const sessionStartedAt = activeSessionStartedAt(row);
      if (sessionStartedAt !== null) runClocks.noteSession(room, sessionStartedAt);
      startedAt = runClocks.noteSnapshotWithoutStart(room, snapshot.runId);
    }
    setRunStartedAt(startedAt);
    for (const [id, at] of snapshot.ended) {
      if (!completedToolsRef.current.has(id)) completedToolsRef.current.set(id, at);
    }
    setActivityLog(prev => mergeActivity(otherRun ? [] : prev, snapshot.activity, completedToolsRef.current));

    // The run's id stays unset: the chat frames may name it by another id, and
    // the first one sets it. Its text and start are kept under the snapshot's id.
    const run = getOrCreateRunState(runsRef.current, snapshot.runId, room);
    const firstWord = !run.turnStarted;
    run.turnStarted = true;
    const liveRun = activeRunIdRef.current;
    const liveText = liveRun ? runsRef.current.get(liveRun)?.bufferText : '';
    // Snapshot text stands in until live text comes; a later snapshot carries it on.
    if (snapshot.text && !liveText && snapshot.text !== run.bufferRaw) {
      run.bufferRaw = snapshot.text;
      run.bufferText = cleanStreamText(snapshot.text).cleaned;
      scheduleStreamingUpdate(snapshot.runId, run.bufferText);
      // A trimmed snapshot made the run look as if it had said nothing yet.
      if (restoredThinkingRef.current === snapshot.runId) {
        resetThinking();
        restoredThinkingRef.current = null;
      }
    } else if (firstWord && !snapshot.text && !liveRun) {
      startThinking(snapshot.runId, startedAt);
      restoredThinkingRef.current = snapshot.runId;
    }
  }, [getGeneration, heartbeatRuns, noteRunEnded, setLastEventTimestamp, setLastFrameAt, setRetry, setProcessingStage, setActivityLog, scheduleStreamingUpdate, startThinking, resetThinking, clearStreamBuffer, runClocks, observeRoomRunStart]);
  useEffect(() => {
    runReadTokenRef.current = getGeneration;
    runReportRef.current = restoreRun;
  }, [getGeneration, restoreRun]);

  // A room opened mid-reply can get the reply's next append before any read
  // reports the run: the gateway sends a connection only what is new since the
  // last frame of the run it sent there, while another room was open. The text
  // before is in the run's snapshot, so a short read goes out at once; the
  // append shows on its own only when that read does not bring it.
  const readRunBase = useCallback(async (room: string, runId: string, run: RunState) => {
    const token = getGeneration();
    const resets = resetsRef.current;
    // The run that sent the read, while it still waits: the room may have been left and opened again since.
    const waiting = () => room === currentSessionRef.current && runsRef.current.get(runId) === run
      && Boolean(run.unbased) && !run.finalized;
    try {
      const read = await readTail(room, QUIET_RUN_READ_ROWS, { join: false });
      restoreRun(room, read.run, token);
      // The read went out after the first append was sent, so the snapshot holds that append.
      const snapshot = read.run.run;
      const joined = snapshot?.text && waiting() && resets === resetsRef.current ? joinStreamText(snapshot.text, run.bufferRaw, run.unbased!) : null;
      if (snapshot && joined !== null) {
        // Its frames name the run by their own id: the run ends under the snapshot's too.
        if (runId !== snapshot.runId) restoredLiveIdRef.current = runId;
        run.bufferRaw = joined;
        run.bufferText = cleanStreamText(joined).cleaned;
      }
    } catch {
      /* the append shows as it is */
    } finally {
      if (waiting()) {
        run.unbased = undefined;
        scheduleStreamingUpdate(runId, run.bufferText);
        setProcessingStage('streaming');
      }
    }
  }, [getGeneration, readTail, restoreRun, scheduleStreamingUpdate, setProcessingStage]);

  // A run's start, the calls it finished and its streamed text belong to it
  // alone. The text shows only while a run is on screen; a restored run's text
  // is kept under the snapshot's id, which its end frames may not name.
  useEffect(() => {
    if (isGenerating) return;
    stopPressedRef.current = false;
    heardRunRef.current = false;
    readProgressRef.current = '';
    setLastFrameAt(0);
    setRetry(null);
    setRunStartedAt(null);
    completedToolsRef.current.clear();
    restoredStageRef.current = null;
    restoredThinkingRef.current = null;
    restoredRunIdRef.current = null;
    restoredLiveIdRef.current = null;
    clearStreamBuffer();
  }, [isGenerating, clearStreamBuffer, setLastFrameAt, setRetry]);

  // ─── Reset transient state on session switch ──────────────────────────────
  useEffect(() => {
    setIsGenerating(false);
    setRunStartedAt(null);
    completedToolsRef.current.clear();
    endedRunsRef.current.clear();
    noticedErrorRunsRef.current.clear();
    restoredStageRef.current = null;
    restoredThinkingRef.current = null;
    restoredRunIdRef.current = null;
    restoredLiveIdRef.current = null;
    voiceSendSeqRef.current += 1;
    voiceRunRef.current = null;
    setLastHeartbeatAt(null);
    ttsHook.trackVoiceMessage('');
    resetTTSState();
    msgHook.resetMessageState(currentSession);
    streamHook.resetStreamState();
    recoveryHook.resetRecoveryState();
    runsRef.current.clear();
    activeRunIdRef.current = null;
    endedRunIdRef.current = null;
    lastGatewaySeqRef.current = null;
    heartbeatRuns.settle();
    heartbeatRowsPendingRef.current = false;
    if (historyRefreshRef.current) {
      clearTimeout(historyRefreshRef.current);
      historyRefreshRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSession]);

  // ─── Load history on connect / recover on reconnect ───────────────────────
  const previousConnectionStateRef = useRef(connectionState);
  useEffect(() => {
    const prevConnection = previousConnectionStateRef.current;

    if (connectionState === 'connected') {
      if (prevConnection === 'reconnecting') {
        setActivityLog(doubtRunning);
        if (wasGeneratingOnDisconnect()) triggerRecovery('reconnect');
      }
      clearDisconnectState();
      // The gateway numbers frames per connection, so the new socket counts from 1 again.
      // What was lost while away is covered by the reconnect read above.
      lastGatewaySeqRef.current = null;
      // A heartbeat's end may have been missed while away; history is read again on connect.
      heartbeatRuns.settle();
      heartbeatRowsPendingRef.current = false;
    }

    if (connectionState === 'reconnecting' && prevConnection === 'connected') {
      captureDisconnectState();
    }

    previousConnectionStateRef.current = connectionState;
  }, [
    connectionState,
    wasGeneratingOnDisconnect,
    triggerRecovery,
    clearDisconnectState,
    captureDisconnectState,
    heartbeatRuns,
    setActivityLog,
  ]);

  // ─── History refresh ──────────────────────────────────────────────────────
  // Reconcile the transcript from history shortly after entries may have been
  // committed (tool results, interim replies, rows the gateway reports). Bursts
  // collapse into one read. A read waits for a full history load still out, and
  // only the latest read started may apply: an older answer that comes back
  // last would otherwise replace a newer transcript and drop committed rows.
  const historyLoadRef = useRef<Promise<void> | null>(null);
  const historyRefreshSeqRef = useRef(0);
  // Whether the pending refresh brings rows in; a quiet run's read asks only for
  // the run, since a short window that shares no row with the screen would
  // replace the transcript.
  const refreshRowsRef = useRef(false);
  // Whether it brings in a prompt. The answer may stream while the read is out, and no
  // later read is due before that run's next tool or its end.
  const refreshPromptRef = useRef(false);
  const scheduleHistoryRefresh = useCallback((what: 'rows' | 'prompt' | 'run' = 'rows') => {
    if (what !== 'run') refreshRowsRef.current = true;
    if (what === 'prompt') refreshPromptRef.current = true;
    if (historyRefreshRef.current) clearTimeout(historyRefreshRef.current);
    const capturedSession = currentSessionRef.current;
    const capturedGeneration = getGeneration();
    historyRefreshRef.current = setTimeout(async () => {
      historyRefreshRef.current = null;
      const withRows = refreshRowsRef.current;
      const withPrompt = refreshPromptRef.current;
      refreshRowsRef.current = false;
      refreshPromptRef.current = false;
      try {
        await historyLoadRef.current;
        // A switch while the old history was loading already started its own
        // subscription. Don't queue a stale refresh ahead of the new room.
        if (capturedSession !== currentSessionRef.current || capturedGeneration !== getGeneration()) return;
        // The read happens now, so its snapshot can speak for every run frame up
        // to now; a frame during the request still invalidates the answer.
        const capturedRunEpoch = getRunEpoch();
        const seq = ++historyRefreshSeqRef.current;
        // A read for the run alone is not united with the transcript, so it is not followed back to it
        const read = await readTail(capturedSession, withRows ? 100 : QUIET_RUN_READ_ROWS, { join: withRows });
        if (capturedSession === currentSessionRef.current) recordHistoryHeartbeat(read.heartbeatAt);
        if (seq !== historyRefreshSeqRef.current) return;
        if (capturedSession !== currentSessionRef.current) return;
        if (capturedGeneration !== getGeneration()) return;
        // The read is united with the transcript held, and the rows made of it all
        // (an empty read is staged too: it can be the answer of another conversation, which absorbTail tells)
        if (withRows && (withPrompt || capturedRunEpoch === getRunEpoch())) {
          stageRead(capturedSession, read).apply({ merge: true });
        }
        // A short read carries the run's whole snapshot: a long one leaves the
        // gateway little room for it. Tool calls a CLI run reports only in its
        // snapshot come in this way too, since a finished one schedules this read.
        // The bare flag counts only while no run has ended on screen in this
        // visit: this read also follows a final, when the gateway may still be
        // letting go of the run.
        const report: RunReport = read.run;
        if (report && (report.run || (report.active === true && endedRunsRef.current.size === 0))) {
          restoreRun(capturedSession, report, capturedGeneration);
        }
        // The gateway reports no run going while a run no frame reaches is on
        // screen: recovery reads again and takes it down once the reply is in. A
        // live run is taken down by its own frames, and a recovery already under
        // way decides for itself.
        else if (
          report?.active === false
          && isGeneratingRef.current
          && Date.now() - lastRunFrameAtRef.current >= QUIET_RUN_POLL_MS
          && !isRecoveryInFlight()
          && !isRecoveryPending()
        ) triggerRecovery('chat-gap');
        else if (
          report?.active === false
          && !isGeneratingRef.current
          && activeRunIdRef.current === null
          && capturedRunEpoch === getRunEpoch()
        ) {
          runClocks.clear(capturedSession);
        }
      } catch {
        /* best-effort */
      }
    }, 300);
  }, [getGeneration, getRunEpoch, readTail, stageRead, recordHistoryHeartbeat, restoreRun, triggerRecovery, isRecoveryInFlight, isRecoveryPending, runClocks]);

  // ─── Follow a run no frame reaches ────────────────────────────────────────
  // An isolated cron run streams to no one and frames can be lost, so a run on
  // screen with no frame lately is read again until a read reports it over.
  useEffect(() => {
    if (!isGenerating || connectionState !== 'connected') return;
    const timer = setInterval(() => {
      if (Date.now() - lastRunFrameAtRef.current < QUIET_RUN_POLL_MS) return;
      // A short read for the run's snapshot; its rows come with the run's end.
      scheduleHistoryRefresh('run');
    }, QUIET_RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [isGenerating, connectionState, scheduleHistoryRefresh]);

  useEffect(() => {
    if (connectionState !== 'connected' || !currentSession) return;
    const startup = historyLoadRef.current === null;
    historyLoadRef.current = loadHistory(currentSession, { startup });
    if (startup && finishOpeningHistory) {
      void historyLoadRef.current.then(finishOpeningHistory, finishOpeningHistory);
    }
  }, [connectionState, currentSession, finishOpeningHistory, loadHistory]);

  // Rooms kept for quick reopening come from this connection's gateway. A reconnect
  // finds the same one; a new connection (another gateway or sign-in) may not.
  const { forgetRooms } = msgHook;
  useEffect(() => {
    if (connectionState !== 'connected' && connectionState !== 'reconnecting') {
      forgetRooms();
      resetRunsRef.current = new Map();
      runClocks.clearAll();
    }
  }, [connectionState, forgetRooms, runClocks, resetRunsRef]);
  // The operator's words and files stay in this tab only while it is the same viewer's.
  const viewer = connectionState === 'connected' || connectionState === 'reconnecting' ? viewerEpoch : null;
  useEffect(() => () => {
    sentRef.current.clear();
    lastWordRef.current.clear();
  }, [viewer]);

  // ─── Subscribe to the open session ────────────────────────────────────────
  // The gateway sends a run started outside the Control UI (a Telegram or
  // Discord message, a heartbeat) only to connections subscribed to its
  // session, along with the rows it commits (`session.message`). A new
  // connection starts with no subscriptions, so subscribe on every connect. A gateway that listed its
  // methods without the subscription has no such rows to send, so nothing is asked.
  const subscribeAbsent = useGatewayLacks('sessions.messages.subscribe');
  useEffect(() => {
    if (connectionState !== 'connected' || !currentSession || subscribeAbsent) return;
    const key = currentSession;
    let current = true;
    rpc('sessions.messages.subscribe', { key })
      .then((res) => {
        // A row committed after the first history read took its snapshot but
        // before the subscription took effect arrives by neither path; read
        // history once more now that later rows will be reported.
        if (current && (res as { subscribed?: unknown } | null)?.subscribed !== false) scheduleHistoryRefresh();
      })
      .catch((err) => {
        console.debug('[ChatContext] sessions.messages.subscribe failed:', err);
      });
    return () => {
      current = false;
      rpc('sessions.messages.unsubscribe', { key }).catch(() => {});
    };
  }, [connectionState, currentSession, subscribeAbsent, rpc, scheduleHistoryRefresh]);

  // ─── Periodic history poll for sub-agent sessions ─────────────────────────
  // Only a sub-agent the session list reports as running is read again: the gateway's rows carry
  // `status` and `hasActiveRun`, and no `state` at all, so one that finished long ago says nothing
  // against polling by its state. A `final` frame the row kept since a run ended counts as done.
  const isSubagentSession = currentSession ? isSubagentSessionKey(currentSession) : false;
  const subagentRow = isSubagentSession
    ? sessions.find(s => getSessionKey(s) === currentSession)
    : undefined;
  const subagentSessionState = subagentRow?.state?.toLowerCase();
  const DONE_STATES = new Set(['idle', 'done', 'final', 'completed', 'error', 'aborted', 'timeout', 'stopped', 'finished', 'ended', 'cancelled']);
  const isSubagentActive = Boolean(subagentRow && isSessionLive(subagentRow))
    && !(subagentSessionState && DONE_STATES.has(subagentSessionState));
  const subagentPollInFlightRef = useRef(false);

  useEffect(() => {
    if (!isSubagentActive || connectionState !== 'connected') return;

    const pollInterval = setInterval(async () => {
      if (subagentPollInFlightRef.current) return;
      subagentPollInFlightRef.current = true;
      try {
        const sk = currentSessionRef.current;
        const capturedGeneration = getGeneration();
        const capturedRunEpoch = getRunEpoch();
        const capturedRestoredRunId = restoredRunIdRef.current;
        // A read put on screen while this one is out (a refresh) is newer than what this one answers
        const readsBefore = readsApplied();
        const read = await readTail(sk, 100);
        if (sk === currentSessionRef.current) recordHistoryHeartbeat(read.heartbeatAt);
        if (sk !== currentSessionRef.current) return;
        const stalePoll = readsApplied() !== readsBefore
          || capturedRunEpoch !== getRunEpoch()
          || restoredRunIdRef.current !== capturedRestoredRunId;
        // Nothing is shown when the read says nothing new; prompts not sent yet are kept
        stageRead(sk, read).apply({ after: readsBefore });
        const report = read.run;
        if (
          !stalePoll
          && report
          && (report.run || (report.active === true && endedRunsRef.current.size === 0) || report.active === false)
        ) {
          restoreRun(sk, report, capturedGeneration);
        }
      } catch {
        /* best-effort */
      } finally {
        subagentPollInFlightRef.current = false;
      }
    }, 3000);

    return () => {
      clearInterval(pollInterval);
      subagentPollInFlightRef.current = false;
    };
  }, [isSubagentActive, connectionState, currentSession, readTail, readsApplied, stageRead, recordHistoryHeartbeat, getGeneration, getRunEpoch, restoreRun]);

  // ─── Watchdog: if stream stalls, recover once ─────────────────────────────
  useEffect(() => {
    if (!isGenerating || !lastEventTimestamp) return;

    const timer = setTimeout(() => {
      const elapsed = Date.now() - lastEventTimestamp;
      if (elapsed >= 12_000 && !isRecoveryInFlight() && !isRecoveryPending()) {
        triggerRecovery('chat-gap');
      }
    }, 12_000);

    return () => clearTimeout(timer);
  }, [
    isGenerating,
    lastEventTimestamp,
    isRecoveryInFlight,
    isRecoveryPending,
    triggerRecovery,
  ]);

  // ─── Subscribe to streaming events ────────────────────────────────────────
  useEffect(() => {
    const flushHeartbeatRows = () => {
      if (!heartbeatRowsPendingRef.current) return;
      heartbeatRowsPendingRef.current = false;
      scheduleHistoryRefresh();
    };

    return subscribe((event: GatewayEvent) => {
      const msg = asAgentFrame(event);
      let recoveryTriggeredThisEvent = false;
      const triggerRecoveryOnce = (reason: RecoveryReason) => {
        if (recoveryTriggeredThisEvent) return;
        recoveryTriggeredThisEvent = true;
        triggerRecovery(reason);
      };

      // Track gateway frame sequence. The counter is per connection and covers
      // every event frame, so it must advance before filtering by type or session.
      if (typeof msg.seq === 'number') {
        const gap = hasSeqGap(lastGatewaySeqRef.current, msg.seq);
        if (gap && (isGeneratingRef.current || Boolean(activeRunIdRef.current))) {
          setActivityLog(doubtRunning);
          triggerRecoveryOnce('frame-gap');
        }
        // The lost frames may hold a heartbeat's end; stop holding its rows back.
        if (gap && heartbeatRuns.running(currentSessionRef.current)) {
          heartbeatRuns.settle();
          flushHeartbeatRows();
        }
        lastGatewaySeqRef.current = updateHighestSeq(lastGatewaySeqRef.current, msg.seq);
      }

      const committed = classifyCommittedRow(msg);
      if (committed) {
        const room = committed.sessionKey;
        if (!isFrameOfRoom(committed.sessionKey, currentSessionRef.current)) {
          if (room && committed.role === 'assistant' && !heartbeatRuns.running(room)) {
            for (const key of roomKeysForFrame(room)) rememberBackgroundReply(key);
          }
          return;
        }
        if (heartbeatRuns.running(committed.sessionKey)) {
          heartbeatRowsPendingRef.current = true;
          return;
        }
        if (committed.role === 'assistant' && msg.event === 'session.message') {
          const row = (msg.payload as { message?: ChatEventPayload['message'] } | undefined)?.message;
          if (row) {
            const finalData = extractFinalMessage({ state: 'final', message: row });
            if (finalData) handleCommittedTTS(finalData.text);
          }
        }
        // Rows of a run on screen are reconciled by its final; a new prompt (an inbound
        // channel message, another agent's message) shows as soon as it is committed.
        const runOnScreen = isGeneratingRef.current || activeRunIdRef.current !== null;
        if (committed.role === 'user' || committed.fromAgent) scheduleHistoryRefresh('prompt');
        else if (!runOnScreen) scheduleHistoryRefresh();
        return;
      }

      // Heartbeats stay quiet: no run on screen, indicator, ping, speech or recovery.
      // A reply one commits is brought in from history once it is over.
      const heartbeat = heartbeatRuns.observe(msg);
      if (heartbeat) {
        const sk = currentSessionRef.current;
        if (heartbeat.sessionKey === sk) {
          recordHeartbeat(Date.now());
        }
        if (heartbeat.ended && heartbeat.sessionKey === sk && !heartbeatRuns.running(sk)) {
          const cp = (msg.payload || {}) as ChatEventPayload;
          if (msg.event === 'chat' && cp.state === 'final' && extractFinalMessages(cp).length > 0) {
            heartbeatRowsPendingRef.current = true;
          }
          flushHeartbeatRows();
        }
        return;
      }

      const classified = classifyStreamEvent(msg);
      if (!classified) return;

      const currentSk = currentSessionRef.current;
      const room = classified.sessionKey;
      const resetRoom = classified.runId && resetRunsRef.current.get(classified.runId);
      if (resetRoom && isFrameOfRoom(room, resetRoom)) return;
      if (!isFrameOfRoom(classified.sessionKey, currentSk)) {
        const outcome = classified.type === 'chat_final' ? outcomeOfFinal(classified.chatPayload ?? {})
          : classified.type === 'chat_error' ? 'failed' : classified.type === 'chat_aborted' ? 'stopped' : null;
        if (room && outcome) {
          for (const key of roomKeysForFrame(room)) noteRunOutcome(key, classified.runId, outcome);
        }
        // The unread mark can be clicked before history catches up. Only keep
        // completed assistant replies, without changing the open chat or playing TTS.
        if (room && classified.type === 'chat_final' && classified.chatPayload) {
          const messages = extractFinalMessages(classified.chatPayload);
          for (const key of roomKeysForFrame(room)) {
            const replies = processChatMessages(messages, { sessionKey: key })
              .filter(row => row.role === 'assistant' && !row.isThinking && !row.streaming);
            const retained = rememberBackgroundReply(key, classified.runId, replies);
            if (noteReply && replies.length) {
              const reply = retained ?? replies[replies.length - 1];
              noteReply(key, classified.runId ?? reply.terminalRunId, replyExcerpt(reply.rawText), reply.timestamp.getTime());
            }
          }
        } else if (room && classified.type === 'lifecycle_end') {
          const lifecycle = classified.agentPayload?.data as { phase?: unknown } | undefined;
          if (lifecycle?.phase === 'end') {
            for (const key of roomKeysForFrame(room)) rememberBackgroundReply(key, classified.runId);
          }
        }
        // Track run start/end clocks for background sessions too, so opening or
        // returning to another agent/subagent mid-flight resumes from its real start.
        if (classified.sessionKey) {
          if (classified.type === 'lifecycle_start') {
            const startedAt = extractLifecycleStartedAt(classified.agentPayload?.data) ?? Date.now();
            runClocks.noteStartForFrame(classified.sessionKey, undefined, startedAt, classified.runId ?? null);
          } else if (classified.type === 'chat_started') {
            runClocks.noteStartForFrame(classified.sessionKey, undefined, Date.now(), classified.runId ?? null);
          } else if (showsRunGoing(classified)) {
            runClocks.noteActiveForFrame(classified.sessionKey, undefined, Date.now(), classified.runId ?? null);
          } else if (
            classified.type === 'lifecycle_end'
            || classified.type === 'chat_final'
            || classified.type === 'chat_aborted'
            || classified.type === 'chat_error'
          ) {
            runClocks.clearForFrame(classified.sessionKey, undefined, Date.now(), classified.runId ?? null);
          }
        }
        if (
          isTopLevelAgentSessionKey(currentSk) &&
          classified.sessionKey &&
          isSubagentSessionKey(classified.sessionKey) &&
          isRootChildSession(classified.sessionKey, getRootAgentSessionKey(currentSk) || currentSk) &&
          (classified.type === 'chat_final' || classified.type === 'lifecycle_end')
        ) {
          triggerRecovery('subagent-complete');
        }
        return;
      }

      const { type } = classified;
      const retrying = readRunRetry(msg);
      const noText = carriesNoText(msg);
      // Everything a run sends is a sign of life, except an empty text frame: the gateway clears its
      // preview with one while the model has said nothing. The same frame does not end a wait.
      if (!noText && !(classified.runId && unavailableRun(classified.runId))) {
        heardRunRef.current = true;
        setLastFrameAt(Date.now());
        setRetry(shown => (retrying ? latestRetry(shown, retrying) : null));
      }
      // A frame of a run still going means something is running now, whatever an
      // earlier read said. Ignored frames, idle agent states and terminal frames
      // (which settle their run themselves) say nothing about that.
      if (showsRunGoing(classified)) {
        runEpochRef.current += 1;
        lastRunFrameAtRef.current = Date.now();
        // Live frames own the stage from here on.
        restoredStageRef.current = null;
      }

      // ── Agent events ────────────────────────────────────────────────────
      if (classified.source === 'agent') {
        const ap = classified.agentPayload!;

        if (type === 'lifecycle_start') {
          // A newer run has begun, so a late final of the run that ended is obsolete.
          endedRunIdRef.current = null;
          // The same run again, after a retry: it is no longer over.
          if (classified.runId) {
            endedRunsRef.current.delete(classified.runId);
            const again = runsRef.current.get(classified.runId);
            if (again) again.finalized = false;
          }
          // A lifecycle-only turn has no chat_started to begin it; clear the
          // speech dedup set here so it can repeat the previous run's tts text.
          resetPlayedSounds();
          const startedAt = runClocks.noteStartForFrame(
            classified.sessionKey,
            currentSk,
            extractLifecycleStartedAt(ap.data) ?? Date.now(),
            classified.runId ?? null,
          );
          setIsGenerating(true);
          setRunStartedAt(startedAt);
          setProcessingStage('thinking');
          setLastEventTimestamp(Date.now());
          return;
        }

        if (type === 'lifecycle_end') {
          const activeRun = activeRunIdRef.current;
          const isRestoredAlias = Boolean(
            activeRun
            && classified.runId
            && activeRun === restoredLiveIdRef.current
            && classified.runId === restoredRunIdRef.current,
          );
          const frameAlreadyEnded = Boolean(
            classified.runId
            && (runsRef.current.get(classified.runId)?.finalized
              || endedRunsRef.current.has(classified.runId)
              || endedRunIdRef.current === classified.runId),
          );
          const isActiveRun = isRestoredAlias
            || (!frameAlreadyEnded && (!activeRun || !classified.runId || activeRun === classified.runId));

          noteRunEnded(classified.runId);
          if (!isActiveRun) return;

          runClocks.clearForFrame(
            classified.sessionKey,
            currentSk,
            Date.now(),
            isRestoredAlias ? null : (classified.runId ?? null),
          );
          setIsGenerating(false);
          setRunStartedAt(null);
          setProcessingStage(null);
          setActivityLog([]);
          setLastEventTimestamp(0);

          incrementGeneration();

          // A run with no chat frame before its end (a final-only reply) is not
          // active, but the lifecycle frame names the run that just ended.
          const endedRun = activeRun ?? classified.runId ?? null;
          const runFinalized = endedRun ? Boolean(runsRef.current.get(endedRun)?.finalized) : false;
          if (!runFinalized) {
            triggerRecovery('reconnect');
            endedRunIdRef.current = endedRun;
            scheduleCompletionPing(endedRun);
          } else {
            // The run already settled; do not carry an older ended run across it.
            endedRunIdRef.current = null;
          }
          activeRunIdRef.current = null;
          return;
        }

        // Any frame of a run still going puts the run on screen when nothing else
        // has: the room opened after its start and no read reported it.
        const frameRun = classified.runId;
        const frameRunOver = Boolean(frameRun && unavailableRun(frameRun));
        if (frameRunOver) {
          // A late frame of a run that is over: it may bring rows, but nothing is going on.
          if (type === 'agent_tool_result' || type === 'tool_item_end') scheduleHistoryRefresh();
          return;
        }
        if (!isGeneratingRef.current && showsRunGoing(classified)) {
          const startedAt = observeRoomRunStart(currentSk, classified.sessionKey, classified.runId);
          setIsGenerating(true);
          setRunStartedAt(startedAt);
          setProcessingStage(prev => prev ?? 'thinking');
        }

        if (type === 'run_retry') {
          setProcessingStage('thinking');
          setLastEventTimestamp(Date.now());
          return;
        }

        if (type === 'assistant_stream') {
          if (!noText) setProcessingStage('streaming');
          setLastEventTimestamp(Date.now());
          return;
        }

        const agentState = ap.state || ap.agentState;

        setLastEventTimestamp(Date.now());

        if (type === 'agent_tool_start') {
          setProcessingStage('tool_use');
          // Some providers number the calls of each reply from 0 again
          if (ap.data?.toolCallId) completedToolsRef.current.delete(ap.data.toolCallId);
          addActivityEntry(ap);
          return;
        }

        if (type === 'agent_tool_result') {
          const completedId = ap.data?.toolCallId;
          if (completedId) {
            completeActivityEntry(completedId, { ...describeToolResult(ap.data), ...(ap.data?.isError === true ? { failed: true } : {}) });
            completedToolsRef.current.set(completedId, Date.now());
          }
          scheduleHistoryRefresh();
          return;
        }

        if (type === 'tool_item_end') {
          scheduleHistoryRefresh();
          return;
        }

        if (type === 'agent_state' && agentState) {
          const stage = deriveProcessingStage(agentState);
          if (stage) setProcessingStage(stage);
        }
        return;
      }

      // ── Chat events ─────────────────────────────────────────────────────
      const cp = classified.chatPayload!;
      const activeRunBefore = activeRunIdRef.current;
      const runId = resolveRunId(classified.runId, activeRunBefore)
        ?? createFallbackRunId(currentSessionRef.current);

      const run = getOrCreateRunState(runsRef.current, runId, currentSessionRef.current);
      run.lastFrameSeq = updateHighestSeq(run.lastFrameSeq, classified.frameSeq);

      // Chat seq is a run-level counter that protocol v4 shares with agent
      // events, so jumps between chat frames are normal and not a gap signal.
      // Dropped frames are caught by the connection-level frame seq check.
      const prevRunSeq = run.lastChatSeq;
      run.lastChatSeq = updateHighestSeq(run.lastChatSeq, classified.chatSeq);

      setLastEventTimestamp(Date.now());

      // The first chat frame of a restored run may name it by another id than its
      // snapshot did. It carries that run on: its tools, text and thinking clock
      // stay, rather than a fresh turn starting over them.
      const restoredId = restoredRunIdRef.current;
      if (
        restoredId && restoredId !== runId && activeRunBefore === null && isGeneratingRef.current
        && !run.turnStarted && !run.finalized && (type === 'chat_status' || type === 'chat_delta')
      ) {
        const restored = runsRef.current.get(restoredId);
        run.turnStarted = true;
        if (!run.bufferRaw && restored?.bufferRaw) {
          run.bufferRaw = restored.bufferRaw;
          run.bufferText = restored.bufferText;
        }
        rebindThinking(restoredId, runId);
        activeRunIdRef.current = runId;
        restoredLiveIdRef.current = runId;
        endedRunIdRef.current = null;
      }

      const beginTurn = (explicitStart: boolean) => {
        activeRunIdRef.current = runId;
        // Once a newer turn has begun, a late final of the run that ended is not this turn's.
        endedRunIdRef.current = null;
        endedRunsRef.current.delete(runId);
        const startedAt = explicitStart
          ? runClocks.noteStartForFrame(classified.sessionKey, currentSk, Date.now(), runId)
          : observeRoomRunStart(currentSk, classified.sessionKey, runId);
        run.startedAt = startedAt;
        run.finalized = false;
        run.turnStarted = true;
        run.startSeen = true;
        run.unbased = undefined;
        run.status = 'started';
        run.stopReason = undefined;
        run.bufferRaw = '';
        run.bufferText = '';

        setIsGenerating(true);
        setRunStartedAt(startedAt);
        resetPlayedSounds();
        setProcessingStage('thinking');
        setActivityLog([]);
        startThinking(runId, startedAt);
      };

      if (type === 'chat_started') {
        beginTurn(true);
        return;
      }

      if (type === 'chat_status') {
        // A run emits several status frames; only one that arrives before any
        // text starts the turn, so a late one cannot wipe a live buffer.
        if (!run.finalized && !run.turnStarted) beginTurn(false);
        else if (!run.finalized && retrying) setProcessingStage('thinking');
        return;
      }

      if (type === 'chat_delta') {
        if (run.finalized) return;
        if (typeof classified.chatSeq === 'number' && prevRunSeq !== null && classified.chatSeq <= prevRunSeq) return;

        if (!isGeneratingRef.current) {
          const startedAt = observeRoomRunStart(currentSk, classified.sessionKey, runId);
          setIsGenerating(true);
          setRunStartedAt(startedAt);
        }
        if (!activeRunIdRef.current) {
          activeRunIdRef.current = runId;
          endedRunIdRef.current = null;
        }
        run.turnStarted = true;

        if (!noText) captureThinkingDuration();

        const delta = extractStreamDelta(cp, run.bufferRaw);
        if (delta) {
          // A bare append with no text before it to go on, on a run this tab did not
          // see start: the reply began before the room opened. The thinking indicator
          // stays up until its snapshot comes.
          const bare = !(cp.message && typeof cp.message !== 'string') && !cp.replace;
          if (!bare) run.unbased = undefined;
          else if (!run.bufferRaw && delta.text && !run.unbased && !run.startSeen) {
            run.unbased = delta.text.length;
            void readRunBase(currentSessionRef.current, runId, run);
          }
          run.bufferRaw = delta.text;
          run.bufferText = delta.cleaned;
          if (run.unbased) {
            setProcessingStage(prev => prev ?? 'thinking');
            return;
          }
          scheduleStreamingUpdate(runId, run.bufferText);
          if (!noText) setProcessingStage('streaming');
          // The words were taken back: nothing is being written.
          else setProcessingStage(prev => (prev === null || (prev === 'streaming' && !run.bufferRaw) ? 'thinking' : prev));
        }
        return;
      }

      if (type === 'chat_final') {
        noteRunEnded(classified.runId);
        // The run chosen for display can be a fallback; only the gateway's own key proves a failure.
        const outcome = outcomeOfFinal(cp);
        const outcomeOf = outcome === 'failed' ? classified.runId : runId;
        if (run.finalized) {
          // The gateway can answer after all once it had reported an error. A run that ended before the
          // last one heard of changes nothing.
          if (lastWordRef.current.get(currentSk)?.key === runId) noteRunOutcome(currentSk, outcomeOf, outcome);
          // A second final for a settled run delivers an interim reply (for
          // example from the message tool) after the answer is on screen.
          // Appending it would misorder the transcript, so reconcile instead.
          scheduleHistoryRefresh();
          return;
        }

        noteRunOutcome(currentSk, outcomeOf, outcome);
        const endedJustBefore = endedRunIdRef.current === runId;
        if (endedJustBefore) endedRunIdRef.current = null;
        const isActiveRun = activeRunBefore !== null
          ? activeRunBefore === runId
          : isGeneratingRef.current || endedJustBefore;

        run.finalized = true;
        run.status = 'ok';
        run.stopReason = cp.stopReason;
        run.bufferRaw = '';
        run.bufferText = '';

        if (activeRunIdRef.current === runId) activeRunIdRef.current = null;
        incrementGeneration();

        if (isActiveRun) {
          runClocks.clearForFrame(classified.sessionKey, currentSk);
          setIsGenerating(false);
          setRunStartedAt(null);
          setProcessingStage(null);
          setActivityLog([]);
          setLastEventTimestamp(0);
          clearStreamBuffer();
        }

        const finalData = extractFinalMessage(cp);
        // The frame's own run id, not a fallback: history records the reply under it. The rows are marked so
        // that history's copy of the reply takes their place.
        const finalMessages = markLiveFinal(processChatMessages(extractFinalMessages(cp)), classified.runId);

        if (finalMessages.length > 0) {
          // The run id from the frame itself, not a fallback: history records the reply under it.
          const merged = mergeFinalMessages(getAllMessages(), finalMessages, classified.runId);
          const thinkingDuration = getThinkingDuration(runId);
          const withDuration = thinkingDuration
            ? patchThinkingDuration(merged, thinkingDuration)
            : merged;
          applyMessageWindow(withDuration, false);
          // The final event carries the reply text only; attachments the agent delivered with it
          // (generated images) are written to the transcript, so reconcile with history once.
          scheduleHistoryRefresh();
        } else {
          triggerRecovery('unrenderable-final');
        }

        // Only the run started by the voice send may consume its fallback;
        // an earlier run that finalizes while a newer send is pending must not.
        const voiceOwner = voiceRunRef.current?.runId === runId;
        handleFinalTTS(finalData, isActiveRun, voiceOwner, runId);
        if (voiceOwner) {
          voiceRunRef.current = null;
        }
        resetThinking();
        pruneRunRegistry(runsRef.current, activeRunIdRef.current);
        return;
      }

      if (type === 'chat_aborted') {
        noteRunEnded(classified.runId);
        noteRunOutcome(currentSk, runId, 'stopped');
        const isActiveRun = activeRunBefore !== null
          ? activeRunBefore === runId
          : isGeneratingRef.current;

        run.finalized = true;
        run.status = undefined;
        run.stopReason = cp.stopReason || 'aborted';
        run.bufferRaw = '';
        run.bufferText = '';

        if (activeRunIdRef.current === runId) activeRunIdRef.current = null;
        incrementGeneration();

        const partialMessagesRaw = extractFinalMessages(cp);
        if (partialMessagesRaw.length > 0) {
          const partialMessages = processChatMessages(partialMessagesRaw);
          if (partialMessages.length > 0) {
            const merged = mergeFinalMessages(getAllMessages(), partialMessages);
            applyMessageWindow(merged, false);
          }
        }

        if (isActiveRun) {
          // History keeps no word of who stopped a run, so the transcript is told here.
          const stopped = stopPressedRef.current ? 'you' as const : 'elsewhere' as const;
          const notice = systemNotice(stopped === 'you' ? 'You stopped it' : 'Stopped');
          applyMessageWindow([...getAllMessages(), { ...notice, stopped, keepThroughRecovery: true }]);
          stopPressedRef.current = false;
          runClocks.clearForFrame(classified.sessionKey, currentSk);
          setIsGenerating(false);
          setRunStartedAt(null);
          setProcessingStage(null);
          setActivityLog([]);
          setLastEventTimestamp(0);
          clearStreamBuffer();
          playCompletionPing(runId);
        }

        if (isActiveRun && voiceRunRef.current?.runId === runId) {
          clearVoiceMessage();
          voiceRunRef.current = null;
        }

        resetThinking();
        pruneRunRegistry(runsRef.current, activeRunIdRef.current);
        return;
      }

      if (type === 'chat_error') {
        noteRunEnded(classified.runId);
        const isActiveRun = activeRunBefore !== null
          ? activeRunBefore === runId
          : isGeneratingRef.current;

        run.finalized = true;
        run.status = undefined;
        run.stopReason = cp.stopReason || cp.errorMessage || cp.error || 'error';
        run.bufferRaw = '';
        run.bufferText = '';

        // The gateway's reason is often the only word the operator gets for a turn that ended in
        // an error: a plain-text answer OpenClaw rejects for a pending ask_user question has no
        // transcript row at all. Keep the reason on screen as a system line (its "Error:" opening
        // lights the pane red) instead of letting it vanish with the run.
        const errorText = chatErrorText(cp);
        // The run chosen for display can be a fallback; only the gateway's own key proves a failure.
        noteRunOutcome(currentSk, classified.runId, 'failed');
        if (errorText && !noticedErrorRunsRef.current.has(runId)) {
          noticedErrorRunsRef.current.add(runId);
          while (noticedErrorRunsRef.current.size > 64) {
            noticedErrorRunsRef.current.delete(noticedErrorRunsRef.current.values().next().value as string);
          }
          const all = getAllMessages();
          const last = all[all.length - 1];
          if (!(last?.role === 'system' && last.rawText === errorText)) {
            applyMessageWindow([...all, { ...systemNotice(errorText), keepThroughRecovery: true }]);
          }
        }

        if (activeRunIdRef.current === runId) activeRunIdRef.current = null;
        incrementGeneration();

        if (isActiveRun) {
          cancelPendingPing();
          runClocks.clearForFrame(classified.sessionKey, currentSk);
          setIsGenerating(false);
          setRunStartedAt(null);
          setProcessingStage(null);
          setActivityLog([]);
          setLastEventTimestamp(0);
          clearStreamBuffer();
        }

        if (isActiveRun) {
          triggerRecovery('unrenderable-final');
        }

        if (isActiveRun && voiceRunRef.current?.runId === runId) {
          clearVoiceMessage();
          voiceRunRef.current = null;
        }

        resetThinking();
        pruneRunRegistry(runsRef.current, activeRunIdRef.current);
      }
    });
  }, [
    getAllMessages,
    applyMessageWindow,
    rememberBackgroundReply,
    noteReply,
    unavailableRun,
    resetRunsRef,
    noteRunEnded,
    setProcessingStage,
    setLastEventTimestamp,
    setActivityLog,
    addActivityEntry,
    completeActivityEntry,
    startThinking,
    rebindThinking,
    captureThinkingDuration,
    scheduleStreamingUpdate,
    readRunBase,
    clearStreamBuffer,
    getThinkingDuration,
    resetThinking,
    triggerRecovery,
    incrementGeneration,
    getGeneration,
    playCompletionPing,
    scheduleCompletionPing,
    cancelPendingPing,
    resetPlayedSounds,
    handleFinalTTS,
    handleCommittedTTS,
    clearVoiceMessage,
    subscribe,
    heartbeatRuns,
    runClocks,
    observeRoomRunStart,
    scheduleHistoryRefresh,
    recordHeartbeat,
    noteRunOutcome,
    setLastFrameAt,
    setRetry,
  ]);

  // ─── Send message ─────────────────────────────────────────────────────────
  // `sendSession`: the chat the message was written in. Something may have to be waited for between the
  // press and this call, and the operator may have opened another chat meanwhile: the message still goes
  // where it was written for, and the chat on screen hears nothing of it.
  // A retry belongs to its original turn, not to the draft. A refusal restores that offer, not a
  // "Not sent" copy in the transcript.
  const sendPrompt = useCallback(async (sendSession: string, text: string, images?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload, retryOf?: SentPrompt): Promise<SendResult> => {
    // Before the session list has answered no chat is open, and the gateway refuses a send without
    // one: the message stays with the operator and nothing goes into the transcript.
    if (!sendSession) return { ok: false, error: 'No chat is open yet. Send it again in a moment.' };
    // While Nerve is reconnecting the socket cannot take the message: it stays in the composer, and
    // the transcript gets no "Not sent" copy that would stay there after it is sent again.
    if (connectionStateRef.current === 'reconnecting') return { ok: false, error: 'Not connected' };
    const onScreen = sendSession === currentSessionRef.current;
    if (!onScreen && isDeletedChat(sendSession)) return { ok: false, error: 'The chat was deleted before this went out.' };
    const isVoice = onScreen && text.startsWith('[voice] ');
    const sendSeq = onScreen ? ++voiceSendSeqRef.current : null;
    if (onScreen) {
      // A newer send owns the pending voice flag; the previous run can no longer clear it.
      voiceRunRef.current = null;
      ttsHook.trackVoiceMessage(text);
    }

    // A message sent while a run is on screen goes into that run or after it (OpenClaw
    // steers it in, or queues it), and the ack cannot say which. The reply streaming
    // stays, and that run ends with its own frames; a run that follows starts with its own.
    const runOnScreen = onScreen && (isGeneratingRef.current || activeRunIdRef.current !== null);
    const { msg: userMsg, tempId } = buildUserMessage({ text, images, uploadPayload, midRun: runOnScreen });

    if (onScreen) {
      incrementGeneration();
      runEpochRef.current += 1;

      // Optimistic insert (functional updater to avoid read-then-write race)
      msgHook.setAllMessages(prev => [...prev, userMsg]);
      msgHook.setMessages((prev: ChatMsg[]) => [...prev, userMsg]);
      setIsGenerating(true);
    }
    const sessionId = sessionsRef.current.find(row => getSessionKey(row) === sendSession)?.sessionId;
    const sending = { key: tempId, sessionId, text, images, uploadPayload };
    sentRef.current.delete(sendSession);
    sentRef.current.set(sendSession, sending);
    if (sentRef.current.size > MAX_SENT_KEPT) sentRef.current.delete(sentRef.current.keys().next().value as string);
    const wordBefore = lastWordRef.current.get(sendSession);
    noteWord(sendSession, tempId, 'sent');
    const sentWord = lastWordRef.current.get(sendSession);
    if (onScreen && !runOnScreen) {
      setLastFrameAt(Date.now());
      setRetry(null);
      const startedAt = runClocks.noteSend(sendSession);
      setRunStartedAt(startedAt);
      setStream((prev: ChatStreamState) => ({ ...prev, html: '', runId: undefined }));
      setProcessingStage('thinking');
    }

    // The bubble's tempId is the send key: the gateway records the prompt under it, so a
    // history read can tell its recorded copy apart from another prompt with the same text.
    const idempotencyKey = tempId;
    if (!retryOf) noteSendKey(sendSession, idempotencyKey);
    try {
      const ack = await sendChatMessage({
        rpc,
        sessionKey: sendSession,
        text,
        images,
        uploadPayload,
        idempotencyKey,
      });

      // Whether a run is going on in a chat that is not on screen is not known here: it may wait for one
      if (runOnScreen || !onScreen) track(ack.runId ?? idempotencyKey);
      // It went out from behind another chat, and the operator has come back: its history has the message
      if (!onScreen && sendSession === currentSessionRef.current) scheduleHistoryRefresh();
      if (onScreen && sendSession === currentSessionRef.current) {
        // A read the gateway took before it accepted this send cannot speak for its run.
        runEpochRef.current += 1;
        if (ack.runId) {
          const runFinalized = Boolean(runsRef.current.get(ack.runId)?.finalized);
          const alreadyEnded = Boolean(
            runFinalized
            || endedRunsRef.current.has(ack.runId)
            || endedRunIdRef.current === ack.runId,
          );
          if (!alreadyEnded) {
            const run = getOrCreateRunState(runsRef.current, ack.runId, sendSession);
            run.status = ack.status;
            run.finalized = false;
            // The run that was on screen when this went out may have ended while the ack was on its
            // way. Then the acknowledged run is the one that follows and nothing else holds the
            // screen, so it takes it: a frame of it that is lost is then caught as a gap.
            const screenFree = !isGeneratingRef.current && activeRunIdRef.current === null;
            if (!runOnScreen || screenFree) {
              activeRunIdRef.current = ack.runId;
              endedRunIdRef.current = null;
              let thinkingFrom = runClocks.get(sendSession)?.startedAt ?? Date.now();
              if (runOnScreen) {
                thinkingFrom = runClocks.noteSend(sendSession, Date.now(), ack.runId);
                setRunStartedAt(thinkingFrom);
                setStream((prev: ChatStreamState) => ({ ...prev, html: '', runId: undefined }));
                setIsGenerating(true);
                setProcessingStage('thinking');
              }
              startThinking(ack.runId, thinkingFrom);
            }
          }
          if (!runFinalized && isVoice && voiceSendSeqRef.current === sendSeq) {
            voiceRunRef.current = { runId: ack.runId };
          }
        }
      }

      // Confirm the message (functional updater to avoid race after await)
      if (onScreen && sendSession === currentSessionRef.current) {
        const confirmMsg = (m: ChatMsg) => m.tempId === tempId ? { ...m, pending: false } : m;
        msgHook.setAllMessages(prev => prev.map(confirmMsg));
        msgHook.setMessages((prev: ChatMsg[]) => prev.map(confirmMsg));
      }
      return { ok: true };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);

      // The message went out and its answer was lost: the gateway may have taken it.
      const unconfirmed = isLostAnswer(e);
      if ((runOnScreen || !onScreen) && unconfirmed) track(idempotencyKey);
      // The Gateway may have taken the prompt while the answer was lost with the connection.
      // Read the session's history for the row the send key records before calling it a
      // failure: the reply can already be on its way, and sending it again would run it twice.
      const token = getGeneration();
      // A run frame on this session after the read goes out (a run starting) is newer than
      // what the read can say of the run.
      const runEpoch = runEpochRef.current;
      let recorded: Awaited<ReturnType<typeof readTail>> | null = null;
      try {
        const read = await readTail(sendSession, HISTORY_LIMIT, { join: false });
        if (historyRecordsSend(read.raw, idempotencyKey)) recorded = read;
      } catch {
        // The read failed (still offline, say): this tab cannot vouch for the send.
      }

      if (recorded) {
        if (sendSession === currentSessionRef.current) {
          const confirmMsg = (m: ChatMsg) => m.tempId === tempId ? { ...m, pending: false, failed: false } : m;
          msgHook.setAllMessages(prev => prev.map(confirmMsg));
          msgHook.setMessages((prev: ChatMsg[]) => prev.map(confirmMsg));
        }
        try {
          if (sendSession === currentSessionRef.current && token === getGeneration()) {
            recordHistoryHeartbeat(recorded.heartbeatAt);
          }
          // The live frames of a run that started after the read went out speak for it, and for
          // the transcript past what the read holds.
          if (sendSession === currentSessionRef.current && token === getGeneration() && runEpoch === runEpochRef.current) {
            // Put the recorded prompt (and anything the run committed) on screen as a history
            // read would, and restore the run it reports so the reply has somewhere to land.
            // A size-limited tail that joins nothing held would start the transcript over and
            // drop the rows and pages held: a refresh, which reads back until it joins, brings it.
            const staged = stageRead(sendSession, recorded);
            if (staged.replaces) scheduleHistoryRefresh();
            else staged.apply({ force: true });
            restoreRun(sendSession, recorded.run, token);
            const runId = recorded.run.active === true ? recorded.run.run?.runId : undefined;
            if (isVoice && runId && voiceSendSeqRef.current === sendSeq) voiceRunRef.current = { runId };
            // The run is over and nothing was on screen before the send. The gateway reads the
            // transcript before it samples the run state, so a run that finished in between is
            // reported over while its reply is not in this read: settle now only when the read
            // holds the reply, and otherwise let recovery read again and settle on that read (a
            // recovery already under way decides for itself).
            if (recorded.run.active === false && !runOnScreen) {
              if (!staged.replaces && rowsHoldSendReply(staged.rows, idempotencyKey)) {
                runClocks.clear(sendSession);
                setIsGenerating(false);
                setRunStartedAt(null);
                setProcessingStage(null);
              } else if (!isRecoveryInFlight() && !isRecoveryPending()) {
                triggerRecovery('chat-gap');
              }
            }
          }
        } catch {
          // The prompt is confirmed either way; a later read reconciles the transcript.
        }
        return { ok: true };
      }

      if (voiceSendSeqRef.current === sendSeq) {
        clearVoiceMessage();
        voiceRunRef.current = null;
      }

      // A message the gateway refused never became the newest one.
      if (!unconfirmed && lastWordRef.current.get(sendSession) === sentWord) putWord(sendSession, wordBefore);
      if (retryOf && !unconfirmed && sentRef.current.get(sendSession) === sending) {
        sentRef.current.set(sendSession, { ...retryOf, refused: errMsg });
      }
      if (retryOf && !unconfirmed && sendSession === currentSessionRef.current) {
        const others = (m: ChatMsg) => m.tempId !== tempId;
        msgHook.setAllMessages(prev => prev.filter(others));
        msgHook.setMessages((prev: ChatMsg[]) => prev.filter(others));
      } else if (sendSession === currentSessionRef.current) {
        const failMsg = (m: ChatMsg) => m.tempId === tempId ? { ...m, pending: false, failed: !unconfirmed, unconfirmed } : m;
        msgHook.setAllMessages(prev => prev.map(failMsg));
        msgHook.setMessages((prev: ChatMsg[]) => prev.map(failMsg));

        if (!unconfirmed) {
          const errMsgBubble = systemNotice(`Send error: ${errMsg}`);
          msgHook.setAllMessages(prev => [...prev, errMsgBubble]);
          msgHook.setMessages((prev: ChatMsg[]) => [...prev, errMsgBubble]);
        }
      }
      // A run that was on screen before this send is still going
      if (onScreen && !runOnScreen) {
        runClocks.clear(sendSession);
        if (sendSession === currentSessionRef.current) {
          setIsGenerating(false);
          setRunStartedAt(null);
          setProcessingStage(null);
        }
      }
      return unconfirmed ? { ok: false, error: errMsg, unconfirmed: true, sendKey: idempotencyKey } : { ok: false, error: errMsg };
    }
  }, [rpc, track, msgHook, ttsHook, noteWord, putWord, clearVoiceMessage, incrementGeneration, setStream, setProcessingStage, setLastFrameAt, setRetry, startThinking, runClocks, readTail, stageRead, restoreRun, recordHistoryHeartbeat, getGeneration, scheduleHistoryRefresh, triggerRecovery, isRecoveryInFlight, isRecoveryPending]);

  // Each chat has a send of its own. Whoever holds one while something is waited for still has the right chat.
  const handleSend = useCallback((text: string, images?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => (
    sendPrompt(currentSession, text, images, uploadPayload)
  ), [sendPrompt, currentSession]);

  // ─── Abort / Reset ────────────────────────────────────────────────────────
  const canStop = intervention?.canStop === true;
  const handleAbort = useCallback(async () => {
    // A run that ends in an error after a Stop did not fail the operator: nothing is offered for it.
    if (canStop) {
      const room = currentSessionRef.current;
      const stopping = activeRunIdRef.current ?? sentRef.current.get(room)?.key ?? restoredRunIdRef.current;
      if (stopping) noteWord(room, stopping, 'stopped');
      sentRef.current.delete(room);
      stopPressedRef.current = true;
    }
    await stopRun();
  }, [canStop, stopRun, noteWord]);

  // ─── Send a failed turn again ─────────────────────────────────────────────
  const idle = !isGenerating && connectionState === 'connected' && !sessionsStale
    && session && writable(session) && !isSessionLive(session) && !session.hasActiveRun && !session.activeRunIds?.length
    // A queued message still runs; one that was withdrawn does not.
    && !intervention?.rows.some(row => row.state !== 'cancelled' && row.state !== 'revoked');
  const { heldSessionId } = msgHook;
  const sessionId = session?.sessionId;
  const offerIn = useCallback((room: string, messages: readonly ChatMsg[]): SentPrompt | null => {
    const sent = sentRef.current.get(room);
    if (sent && (!sent.sessionId || sent.sessionId === sessionId) && canSendAgain(messages, sent)) return sent;
    // The rows are of a conversation a reset has replaced since.
    const shown = heldSessionId(room);
    if (shown && sessionId && shown !== sessionId) return null;
    // A failure this tab never saw sent — a reload, another window — the keyed transcript can still offer.
    // Whatever was heard since then supersedes it: its Retry must not send these older words.
    const recorded = sendAgainFromHistory(messages);
    if (!recorded || !isNewestOutcome(getAllMessages(), recorded.key, lastWordRef.current.get(room), sessionId)) return null;
    return { ...recorded, ...(sessionId ? { sessionId } : {}) };
  }, [sessionId, heldSessionId, getAllMessages]);
  const eligible = useMemo(() => {
    void sentRevision;
    return idle ? offerIn(currentSession, msgHook.messages) : null;
  }, [idle, offerIn, msgHook.messages, currentSession, sentRevision]);
  const eligibleRef = useRef<SentPrompt | null>(null);
  useLayoutEffect(() => {
    eligibleRef.current = eligible;
    // A failure read from the transcript is heard of as well: what comes next is newer than it.
    if (eligible) {
      const word = lastWordRef.current.get(currentSession);
      if (word?.key !== eligible.key || word.outcome !== 'failed') noteWord(currentSession, eligible.key, 'failed');
    }
    return () => { eligibleRef.current = null; };
  }, [eligible, currentSession, noteWord]);
  const failedTurn = useMemo(() => {
    if (!eligible) return null;
    const sent = eligible;
    const room = currentSession;
    return {
      sessionKey: room, key: sent.key, refused: sent.refused,
      async send(withoutMissing = false): Promise<RetryResult> {
        // Both the banner and transcript hold this offer. Recheck it after every wait: the first send
        // starts a new epoch synchronously, and so does a run that begins meanwhile.
        const epoch = getRunEpoch();
        const current = () => eligibleRef.current?.key === sent.key
          && currentSessionRef.current === room && !activeRunIdRef.current && epoch === getRunEpoch()
          && offerIn(room, getAllMessages())?.key === sent.key;
        if (!current()) return MOVED_ON;
        // Frames can have been missed, so the transcript is read again: the chat may have gone on, and a
        // prompt known only from there has to be had whole, with every file it came with.
        let prompt = sent;
        try {
          const before = readsApplied();
          const read = await readTail(room, HISTORY_LIMIT, { join: false });
          if (!current()) return MOVED_ON;
          const staged = stageRead(room, read);
          if (staged.replaces) {
            scheduleHistoryRefresh();
            return MOVED_ON;
          }
          staged.apply({ merge: true, after: before });
          if (!current()) return MOVED_ON;
          if (sent.fromHistory) {
            const recorded = await readRecordedPrompt({ rpc: historyRpc, sessionKey: room, key: sent.key, read });
            if (!recorded) return { ok: false, error: 'The whole message could not be read back, and part of it would be missing. Write it again as a new message.' };
            prompt = { ...sent, files: undefined, ...recorded };
          }
        } catch {
          // What this tab sent itself it still has, words and files.
          if (sent.fromHistory) return { ok: false, error: 'The chat could not be read to check the message and its files.' };
        }
        if (!current()) return MOVED_ON;
        const { uploadPayload, missing } = await filesToSendAgain(prompt, getSessionAgentId(room));
        if (!current()) return MOVED_ON;
        const rest = Boolean(prompt.text.trim() || prompt.images?.length || uploadPayload);
        if (missing.length && !(withoutMissing && rest)) return { ok: false, missing, rest };
        const result = await sendPrompt(room, prompt.text, prompt.images, uploadPayload, sent);
        return result.ok || result.unconfirmed ? { ok: true } : { ok: false, error: result.error };
      },
    };
  }, [eligible, currentSession, getRunEpoch, getAllMessages, sendPrompt, offerIn, readsApplied, readTail, stageRead, scheduleHistoryRefresh, historyRpc]);

  const resetTarget = useRef<{ key: string; id?: string; epoch: number } | null>(null);
  const guarded = (interventionAccess?.guarded ?? Boolean(session?.sessionId)) || Array.isArray(session?.activeRunIds);
  const handleReset = useCallback(() => {
    resetTarget.current = { key: currentSession, id: session?.sessionId, epoch: connectionEpoch };
    setShowResetConfirm(true);
  }, [currentSession, session?.sessionId, connectionEpoch]);

  const confirmReset = useCallback(async () => {
    setShowResetConfirm(false);
    const target = resetTarget.current;
    resetTarget.current = null;
    const resetSession = currentSessionRef.current;
    if (!resetSession || (target && (target.key !== resetSession || target.epoch !== connectionEpoch))) return;
    const discardedReply = replyMarkers?.get(resetSession);
    // Take the ids before awaiting the reset, in case the user leaves this room meanwhile.
    const resetRuns = resetRunsRef.current;
    const ids = new Set<string>();
    for (const row of getAllMessages().slice(-MAX_RESET_RUNS)) {
      const id = row.liveFinal?.runId ?? row.terminalRunId;
      if (id) ids.add(id);
    }
    // Keep active runs last so a long transcript cannot evict them from the bounded map.
    for (const id of runsRef.current.keys()) ids.add(id);
    const running = runClocks.get(resetSession)?.runId;
    if (running) ids.add(running);
    try {
      if (sessionsStaleRef.current) throw new Error(SESSIONS_STALE_MESSAGE);
      if ((guarded && !target?.id?.trim()) || (target && target.id !== session?.sessionId)) {
        throw new Error('Conversation changed. Refresh and confirm again.');
      }
      await rpc('sessions.reset', { key: resetSession, ...(guarded ? { expectedSessionId: target?.id } : {}) });
      // The roster and the history can both show the new conversation before this answer comes. The old
      // one is over either way. What the screen shows decides what goes: a transcript read from the new
      // conversation stays, one of the old conversation (or of none known) is cleared.
      const rosterMoved = Boolean(target && sessionsRef.current.find(row => getSessionKey(row) === resetSession)?.sessionId !== target.id);
      const shown = currentSessionRef.current === resetSession ? msgHook.heldSessionId(resetSession) : null;
      const replaced = Boolean(target && shown && shown !== target.id);
      if (!rosterMoved && !replaced) clearIntervention();
      if (resetRuns !== resetRunsRef.current) return;
      if (!rosterMoved && !replaced && currentSessionRef.current === resetSession) {
        for (const id of runsRef.current.keys()) ids.add(id);
      }
      for (const id of ids) resetRuns.set(id, resetSession);
      while (resetRuns.size > MAX_RESET_RUNS) resetRuns.delete(resetRuns.keys().next().value as string);
      if (!replaced || ids.has(runClocks.get(resetSession)?.runId ?? '')) runClocks.clear(resetSession);
      sentRef.current.delete(resetSession);
      putWord(resetSession, undefined);
      // Evict cached room and oversized-row state for the reset session even if the user switched rooms.
      msgHook.discardHistory(resetSession);
      // The old conversation's replies go with it, also those still owed a marker.
      markSessionRead(resetSession, discardedReply, { discarded: true });
      if (currentSessionRef.current !== resetSession) return;
      if (replaced) {
        for (const [id, run] of runsRef.current) if (ids.has(id)) {
          run.finalized = true;
          run.status = undefined;
          run.bufferRaw = '';
          run.bufferText = '';
          run.unbased = undefined;
        }
        // The new conversation's own reply can be on screen already, from a frame or from its history.
        const shown = activeRunIdRef.current ?? restoredRunIdRef.current;
        if (!shown || ids.has(shown)) {
          setIsGenerating(false);
          setRunStartedAt(null);
          activeRunIdRef.current = null;
          resetStreamState();
        }
        // No read still out for the old conversation may bring it back.
        resetsRef.current += 1;
        historyRefreshSeqRef.current += 1;
        recoveryHook.resetRecoveryState();
        historyLoadRef.current = loadHistory(resetSession, { restart: true });
        return;
      }
      resetsRef.current += 1;
      const msg = systemNotice('Session reset. Starting fresh.');
      // What was loaded belongs to the conversation that is gone, and so does every read still out for it
      // (a history load, a refresh, a recovery, a poll): none may bring it back
      if (historyRefreshRef.current) {
        clearTimeout(historyRefreshRef.current);
        historyRefreshRef.current = null;
      }
      historyRefreshSeqRef.current += 1;
      recoveryHook.resetRecoveryState();
      // When the roster has moved, a reply on screen that was not captured above is the new conversation's
      const shownRun = activeRunIdRef.current ?? restoredRunIdRef.current;
      const keepShown = rosterMoved && Boolean(shownRun) && !ids.has(shownRun!);
      if (!keepShown) {
        cancelPendingPing();
        setIsGenerating(false);
        setRunStartedAt(null);
        activeRunIdRef.current = null;
        endedRunIdRef.current = null;
      }
      // Preserve finalized-run tombstones so delayed pre-reset chat_final frames cannot append
      // stale replies onto the fresh transcript, while clearing active buffers and unbased state.
      for (const [id, run] of runsRef.current) {
        if (rosterMoved && !ids.has(id)) continue;
        run.finalized = true;
        run.status = undefined;
        run.bufferRaw = '';
        run.bufferText = '';
        run.unbased = undefined;
      }
      pruneRunRegistry(runsRef.current, keepShown ? shownRun! : null);
      if (!keepShown) resetStreamState();
      msgHook.setAllMessages([msg]);
      msgHook.applyMessageWindow([msg], true);
      // The new conversation may already have rows of its own
      if (rosterMoved) historyLoadRef.current = loadHistory(resetSession, { restart: true });
    } catch (e) {
      if (currentSessionRef.current !== resetSession) return;
      const errMsg = e instanceof Error ? e.message : String(e);
      const msg = systemNotice(`Reset failed: ${errMsg}`);
      msgHook.setAllMessages(prev => [...prev, msg]);
      msgHook.setMessages((prev: ChatMsg[]) => [...prev, msg]);
    }
  }, [getAllMessages, msgHook, recoveryHook, resetStreamState, cancelPendingPing, rpc, runClocks, resetRunsRef, replyMarkers, markSessionRead,
    guarded, connectionEpoch, session?.sessionId, clearIntervention, loadHistory, putWord]);

  const cancelReset = useCallback(() => {
    resetTarget.current = null;
    setShowResetConfirm(false);
  }, []);

  // ─── Context value ────────────────────────────────────────────────────────
  const streamValue = useMemo<ChatStreamValue>(() => ({
    stream: streamHook.stream,
    processingStage: streamHook.processingStage,
    lastEventTimestamp: streamHook.lastFrameAt,
    retry: streamHook.retry,
    activityLog: streamHook.activityLog,
    currentToolDescription: streamHook.currentToolDescription,
  }), [streamHook.stream, streamHook.processingStage, streamHook.lastFrameAt, streamHook.retry, streamHook.activityLog, streamHook.currentToolDescription]);

  const value = useMemo<ChatStateValue>(() => ({
    messages: msgHook.messages,
    isGenerating,
    runStartedAt,
    lastHeartbeatAt,
    handleSend,
    handleAbort,
    handleReset,
    intervention,
    failedTurn,
    loadHistory: loadHistory,
    prefetchHistory: msgHook.prefetchHistory,
    loadMore: msgHook.loadMore,
    hasMore: msgHook.hasMore,
    olderHistory: msgHook.older,
    retryOlderHistory: msgHook.retryOlder,
    rowsAbove: msgHook.rowsAbove,
    readOlderHistory: msgHook.readOlder,
    showRowsFrom: msgHook.showFrom,
    showFullMessage: msgHook.showFullMessage,
    dismissReloadedHistory: msgHook.dismissReloaded,
    historyLoaded: msgHook.historyLoaded,
    showResetConfirm,
    confirmReset,
    cancelReset,
  }), [
    msgHook.messages,
    isGenerating,
    runStartedAt,
    lastHeartbeatAt,
    handleSend,
    handleAbort,
    handleReset,
    intervention,
    failedTurn,
    loadHistory,
    msgHook.prefetchHistory,
    msgHook.loadMore,
    msgHook.hasMore,
    msgHook.older,
    msgHook.retryOlder,
    msgHook.rowsAbove,
    msgHook.readOlder,
    msgHook.showFrom,
    msgHook.showFullMessage,
    msgHook.dismissReloaded,
    msgHook.historyLoaded,
    showResetConfirm,
    confirmReset,
    cancelReset,
  ]);

  return (
    <ChatContext.Provider value={value}>
      <ChatStreamContext.Provider value={streamValue}>
        {children}
      </ChatStreamContext.Provider>
    </ChatContext.Provider>
  );
}

/** The room's chat without the fields that change on every streamed frame: what the shell reads. */
// eslint-disable-next-line react-refresh/only-export-components -- hook export is intentional
export function useChatState() {
  const ctx = useContext(ChatContext);
  if (!ctx) throw new Error('useChatState must be used within ChatProvider');
  return ctx;
}

/** The streamed text, stage and tool lines of the run on screen; its readers render with every frame. */
// eslint-disable-next-line react-refresh/only-export-components -- hook export is intentional
export function useChatStream() {
  const ctx = useContext(ChatStreamContext);
  if (!ctx) throw new Error('useChatStream must be used within ChatProvider');
  return ctx;
}

/** All of the room's chat, the streamed fields included. */
// eslint-disable-next-line react-refresh/only-export-components -- hook export is intentional
export function useChat(): ChatContextValue {
  const state = useChatState();
  const stream = useChatStream();
  return useMemo(() => ({ ...state, ...stream }), [state, stream]);
}
