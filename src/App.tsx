/**
 * App.tsx - Main application layout component
 * 
 * This component focuses on layout and composition.
 * Connection management is handled by useConnectionManager.
 * Dashboard data fetching is handled by useDashboardData.
 */
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { CanvasPanel } from '@/features/canvas/CanvasPanel';
import { OpenCanvas, useCanvas } from '@/features/canvas/useCanvas';
import { flushSync } from 'react-dom';
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  lazy,
  Suspense,
  type ComponentPropsWithRef,
  type CSSProperties,
  type UIEvent as ReactUIEvent,
} from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext, type RemoveAgentOpts, type SpawnSessionOpts } from '@/contexts/SessionContext';
import { useChatState, useChatStream, type ChatStreamValue } from '@/contexts/ChatContext';
import { useSettings, type STTInputMode } from '@/contexts/SettingsContext';
import { getSessionKey, type Memory } from '@/types';
import type { KanbanFilters } from '@/features/kanban/hooks/useKanban';
import { useConnectionManager } from '@/hooks/useConnectionManager';
import { useDashboardData } from '@/hooks/useDashboardData';
import { warmSounds } from '@/features/voice/audio-feedback';
import { useGatewayRestart } from '@/hooks/useGatewayRestart';
import { BootMark } from '@/components/BootMark';
import { TopBar } from '@/components/TopBar';
import { SilentBoundary } from '@/components/SilentBoundary';
import { StatusBar } from '@/components/StatusBar';
const ConfirmDialog = lazy(() => import('@/components/ConfirmDialog').then(m => ({ default: m.ConfirmDialog })));
import type { WorkspaceSearch } from '@/features/command-palette/workspaceResults';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatPanelHandle, DescribeParty } from '@/features/chat/ChatPanel';
import { describeAgentParty } from '@/features/chat/agentMessages';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { ViewMode } from '@/features/command-palette/commands';
import { ResizablePanels } from '@/components/ResizablePanels';
import { Pane } from '@/components/ui/Pane';
import { UpdateNotice } from '@/pwa/UpdateNotice';
import { ConnectDialog } from '@/features/connect/ConnectDialog';
import { PushSubscriptionSync } from '@/push/PushSubscriptionSync';
import { getContextLimit } from '@/lib/constants';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { BACK_PRIORITY_RETURN, BACK_PRIORITY_VIEW } from '@/pwa/backNavigation';
import { parseAppDeepLink, takeAppDeepLink, type AppDeepLink } from '@/pwa/deepLinks';
import { fleetCounts, fleetPane, isSessionLive, sessionPaneState } from '@/lib/paneState';
import { ChatProgress, ChatProgressProvider } from '@/features/progress/ChatProgress';
import { useBoardFleet } from '@/features/attention/boardFleet';
import { shadeFor, useAgentHues } from '@/lib/agentColors';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { getChatRoomNames, getRootAgentId, isSubagentSessionKey, isTopLevelAgentSessionKey, pickDefaultSessionKey } from '@/features/sessions/sessionKeys';
import { agentSwitchKeyApplies, getAdjacentAgentSessionKey } from '@/features/sessions/agentSwitch';
import { buildAgentSidebarTree, flattenAllTreeNodes } from '@/features/sessions/sessionTree';
import { pruneHiddenRows, useHiddenRows } from '@/features/sessions/hiddenRows';
import { usePinnedSessions } from '@/features/sessions/pinnedSessions';
import { createAgentSwitchCommands, createCommands, createModelCommands, createSessionCommands } from '@/features/command-palette/commands';
import { PanelErrorBoundary } from '@/components/PanelErrorBoundary';
import { DEFAULT_CHAT_PATH_LINKS_CONFIG, parseChatPathLinksConfig, type ChatPathLinksConfig } from '@/features/chat/chatPathLinks';
import { fileTabId, tabFilePath } from '@/features/file-browser/fileTabId';
import { useOpenFiles } from '@/features/file-browser/hooks/useOpenFiles';
import type { FileTreeChangeEvent } from '@/features/file-browser/FileTreePanel';
import type { TreeSnapshot } from '@/features/file-browser/hooks/useFileTree';
import { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import { useEdgeSwipeToOpen } from '@/features/file-browser/hooks/useEdgeSwipeToOpen';
import type { OpenTarget } from '@/features/attention';
import { jumpAttention } from '@/features/attention/attentionSegment';
import { consumeIntroFlag } from '@/features/attention/attentionStorage';
import { getInitialViewMode } from '@/features/attention/initialViewMode';
import type { TabId } from '@/features/workspace/WorkspaceTabs';
import type { OpenSettingsRequest } from '@/features/models/types';
import { type BeadLinkTarget, type OpenBeadTab, buildBeadTabId } from '@/features/beads';
import { isRawAssetFile } from '@/features/file-browser/utils/fileTypes';
import { buildAgentRootSessionKey, getAgentDisplayName, getSessionDisplayLabel } from '@/features/sessions/sessionKeys';
import { shouldGuardWorkspaceSwitch } from '@/features/workspace/workspaceSwitchGuard';
import { getListedWorkspaceAgentId, getWorkspaceAgentId, getWorkspaceRootSessionKey } from '@/features/workspace/workspaceScope';
import type { VoiceCallTarget } from '@/features/voice-call/useVoiceCall';
import { MissedCallsButton, type AgentIdentity } from '@/features/calls/MissedCallsButton';
import { useIncomingCalls } from '@/features/calls/useIncomingCalls';
import { buildCallBackOpening, buildIncomingCallOpening } from '@/features/calls/opening';

import type { CallRequest } from '@/features/calls/types';
import { notesStore, ScratchpadButton, ScratchpadCapture, ScratchpadPad, useScratchpad } from '@/features/scratchpad';
import type { ServerEvent } from '@/hooks/useServerEvents';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { questionTranscript } from '@/features/questions/questionSummaryRows';
import { pendingForSession, sessionsAwaitingAnswer } from '@/features/questions/questionModel';
import type { ComposerQuestion } from '@/features/chat/types';
import { fetchGatewayRoute, useGatewayLacks, useSubagentSpawnAbsent, workspaceFilesRouteKey } from '@/lib/gatewayMethods';

// Lazy-loaded features (not needed in initial bundle)
const SettingsDrawer = lazy(() => import('@/features/settings/SettingsDrawer').then(m => ({ default: m.SettingsDrawer })));
const CommandPalette = lazy(() => import('@/features/command-palette/CommandPalette').then(m => ({ default: m.CommandPalette })));

// Lazy-loaded side panels
const SessionList = lazy(() => import('@/features/sessions/SessionList').then(m => ({ default: m.SessionList })));
const WorkspacePanel = lazy(() => import('@/features/workspace/WorkspacePanel').then(m => ({ default: m.WorkspacePanel })));

// Lazy-loaded view modes & heavy surfaces (keeps Desk boot bundle small)
// Keep the Desk UI out of Chat and Tasks when only the counts are needed.
const AttentionView = lazy(() => import('@/features/attention/AttentionView').then(m => ({ default: m.AttentionView })));
const BoardFleetReader = lazy(() => import('@/features/attention/BoardFleetReader').then(m => ({ default: m.BoardFleetReader })));
let chatPanelImport: Promise<typeof import('@/features/chat/ChatPanel')> | undefined;
const loadChatPanel = () => chatPanelImport ??= import('@/features/chat/ChatPanel');
const ChatPanel = lazy(() => loadChatPanel().then(m => ({ default: m.ChatPanel })));
const FileTreePanel = lazy(() => import('@/features/file-browser/FileTreePanel').then(m => ({ default: m.FileTreePanel })));
const TabbedContentArea = lazy(() => {
  // The tab area always mounts Chat. Start both downloads together and let
  // Chat's own error boundary handle a failed import without blocking file tabs.
  void loadChatPanel().catch(() => { chatPanelImport = undefined; });
  return import('@/features/file-browser/TabbedContentArea').then(m => ({ default: m.TabbedContentArea }));
});
const WorkspaceSwitchDialog = lazy(() => import('@/components/WorkspaceSwitchDialog').then(m => ({ default: m.WorkspaceSwitchDialog })));
const SpawnAgentDialog = lazy(() => import('@/features/sessions/SpawnAgentDialog').then(m => ({ default: m.SpawnAgentDialog })));
const IncomingCallSheet = lazy(() => import('@/features/calls/IncomingCallSheet').then(m => ({ default: m.IncomingCallSheet })));
const QuestionDock = lazy(() => import('@/features/questions/QuestionDock').then(m => ({ default: m.QuestionDock })));
const KanbanPanel = lazy(() => import('@/features/kanban/KanbanPanel').then(m => ({ default: m.KanbanPanel })));
const ModelsView = lazy(() => import('@/features/models/ModelsView').then(m => ({ default: m.ModelsView })));
const VoiceCallOverlay = lazy(() => import('@/features/voice-call/VoiceCallOverlay').then(m => ({ default: m.VoiceCallOverlay })));

interface AppProps {
  onLogout?: () => void;
}

interface PendingWorkspaceSwitch {
  targetLabel: string;
  /** Set when the transition removes this agent: Discard then runs only after the removal succeeded. */
  removingAgentId?: string;
  execute: () => Promise<void>;
  resolve: (didSwitch: boolean) => void;
  reject: (error: unknown) => void;
}

function buildWorkspaceSwitchErrorMessage(result: {
  failedPath?: string;
  conflict?: boolean;
}): string {
  const fileLabel = result.failedPath || 'a dirty file';
  if (result.conflict) {
    return `${fileLabel} changed on disk. Resolve it before switching agents.`;
  }
  return `Could not save ${fileLabel}. Resolve it before switching agents.`;
}

// A plain view link can choose the first render. Links to individual items
// still need their routing logic, including the fallback for a missing session.
function directView(link: AppDeepLink | null): ViewMode | null {
  if (!link || link.sessionKey || link.taskId || link.proposalId) return null;
  return link.view;
}

function saveViewMode(mode: ViewMode): void {
  try { localStorage.setItem('nerve:viewMode', mode); } catch {
    /* ignore */
  }
}

/** Read the entry view without removing the link until the layout effect runs. */
function readInitialViewMode(canShowKanban: boolean, canShowModels: boolean): ViewMode {
  const introFresh = consumeIntroFlag();
  const linked = directView(parseAppDeepLink(window.location.search, window.location.pathname));
  if (linked) return linked;

  let saved: string | null = null;
  try {
    saved = localStorage.getItem('nerve:viewMode');
  } catch {
    // ignore storage errors
  }
  return getInitialViewMode(canShowKanban, { saved, introFresh }, canShowModels);
}

/**
 * Nonces for open requests sent to the workspace panel, the top bar and Tasks. The first two
 * dedupe nonces in module scope across remounts, so one is never reused in the page's life.
 */
let lastOpenRequestNonce = Date.now();
function nextOpenRequestNonce(): number {
  lastOpenRequestNonce += 1;
  return lastOpenRequestNonce;
}

const NO_AWAITING_SESSIONS: Record<string, boolean> = {};
/** Recent file changes kept for the tree and the Config tab; each handles those it has not seen yet. */
const MAX_RECENT_FILE_CHANGES = 500;
/** The chat panel with what changes on every streamed frame, read here so the shell does not render with it. */
function LiveChatPanel(props: Omit<ComponentPropsWithRef<typeof ChatPanel>, keyof ChatStreamValue>) {
  const stream = useChatStream();
  return <ChatPanel {...props} {...stream} />;
}

export default function App({ onLogout }: AppProps) {
  // Gateway state
  const {
    connectionState, connectError, reconnectAttempt, retryNow, model,
  } = useGateway();

  // Browser connectivity, so the installed app can say plainly when nothing can be sent.
  const isOnline = useOnlineStatus();

  // Session state
  const {
    sessions, sessionsLoading, sessionsReady, sessionsStale, currentSession, setCurrentSession,
    busyState, agentStatus, streamedTokens, unreadSessions, markSessionRead, replyMarkers, refreshSessions, deleteSession, removeAgent, getAgentRemovalInfo, spawnSession, renameSession,
    agentName, identityNames, defaultSessionKey,
  } = useSessionContext();

  // Chat state
  const {
    messages, isGenerating, runStartedAt, lastHeartbeatAt,
    handleSend, handleAbort, handleReset, intervention, failedTurn,
    loadMore, hasMore, olderHistory, retryOlderHistory, rowsAbove, readOlderHistory, showRowsFrom, showFullMessage, dismissReloadedHistory, historyLoaded, prefetchHistory,
    showResetConfirm, confirmReset, cancelReset,
  } = useChatState();

  // OpenClaw ask_user questions: the dock above the composer, summaries in the transcript,
  // and the agents column lit for every session whose agent waits on an answer.
  const questions = useQuestionsContext();
  const questionState = questions?.state;
  const awaitingSessions = useMemo(
    () => (questionState ? sessionsAwaitingAnswer(questionState) : NO_AWAITING_SESSIONS),
    [questionState],
  );
  const pendingQuestions = useMemo(
    () => (questionState ? pendingForSession(questionState, currentSession) : []),
    [questionState, currentSession],
  );
  const { chatMessages, searchRowsAbove } = useMemo(
    () => questionTranscript(messages, rowsAbove, questionState, currentSession),
    [messages, rowsAbove, questionState, currentSession],
  );
  // The dock and composer address the same request, even when more than one is waiting.
  const [selectedQuestion, setSelectedQuestion] = useState<{ room: string; id: string } | null>(null);
  const activeQuestion = pendingQuestions.find((p) => selectedQuestion?.room === currentSession && p.id === selectedQuestion.id)
    ?? pendingQuestions[0];
  const composerQuestion: ComposerQuestion | undefined = activeQuestion && questions && questions.canResolve !== false ? {
    id: activeQuestion.id,
    busy: Boolean(questions.state.submitting[activeQuestion.id]),
    secret: activeQuestion.questions.some((q) => q.isSecret),
    route: (text) => questions.routeComposerMessage(currentSession, text, activeQuestion.id),
  } : undefined;

  // The top bar's words and its pane count what the Desk's heading counts, on every view: the
  // Desk publishes its counts while it is on screen and BoardFleetReader keeps them current
  // while it is not. The fleet by agent stands in until the first of them has answered.
  const agentFleet = useMemo(
    () => fleetCounts({ sessions, busyState, unreadSessions, agentStatus, awaitingSessions, generating: isGenerating, currentSessionKey: currentSession }),
    [sessions, busyState, unreadSessions, agentStatus, awaitingSessions, isGenerating, currentSession],
  );
  const boardFleet = useBoardFleet();
  const shellFleet = boardFleet ?? agentFleet;
  // The whole fleet in one pane: drives the brand pane and the animated logo in the top bar.
  const shellActivity = fleetPane(shellFleet);

  // Who speaks in the open room and what the session is called when that is not the agent
  // (a Telegram peer, a Discord channel, a cron job). The rule lives in getChatRoomNames.
  const chatRoomNames = useMemo(
    () => getChatRoomNames(currentSession, sessions, agentName, identityNames),
    [currentSession, sessions, agentName, identityNames],
  );

  // Identity hue of the open session's agent family, for the chat header and transcript panes.
  const currentRootAgentId = chatRoomNames.agentId;
  const currentRootIds = useMemo(() => (currentRootAgentId ? [currentRootAgentId] : []), [currentRootAgentId]);
  const { hueFor } = useAgentHues(currentRootIds);
  const currentAgentHue = currentRootAgentId
    ? shadeFor(hueFor(currentRootAgentId), isSubagentSessionKey(currentSession) ? 1 : 0)
    : undefined;

  // A call targets the agent's own main session, so speech, transcripts and
  // consult work land in the same conversation the agent uses everywhere else.
  const [voiceCallTarget, setVoiceCallTarget] = useState<VoiceCallTarget | null>(null);
  // The missed-calls panel closes on Escape; while it is open the chat shortcuts leave Escape to it.
  const [missedPanelOpen, setMissedPanelOpen] = useState(false);
  const handleCallAgent = useCallback(() => {
    if (!currentRootAgentId) return;
    const rootKey = `agent:${currentRootAgentId}:main`;
    const rootSession = sessions.find((session) => getSessionKey(session) === rootKey);
    const callName = rootSession
      ? getAgentDisplayName(rootSession, currentRootAgentId, agentName)
      : chatRoomNames.agentName || agentName || currentRootAgentId;
    setVoiceCallTarget({
      sessionKey: rootKey,
      agentId: currentRootAgentId,
      agentName: callName,
      agentHue: hueFor(currentRootAgentId),
    });
  }, [agentName, chatRoomNames.agentName, currentRootAgentId, hueFor, sessions]);
  const closeVoiceCall = useCallback(() => setVoiceCallTarget(null), []);

  // ── Agent → operator calls ──
  // Name and hue for any agent that calls, from its main session when known.
  const describeCallingAgent = useCallback((agentId: string): AgentIdentity => {
    const rootKey = `agent:${agentId}:main`;
    const rootSession = sessions.find((session) => getSessionKey(session) === rootKey);
    return {
      name: getAgentDisplayName(rootSession, agentId, agentName),
      hue: hueFor(agentId),
    };
  }, [agentName, hueFor, sessions]);

  // Both ends of an agent-to-agent message in the open chat.
  const describeParty = useCallback<DescribeParty>((who) => {
    const party = describeAgentParty(who, sessions, agentName);
    const hue = party.agentId && shadeFor(hueFor(party.agentId), who.sessionKey && isSubagentSessionKey(who.sessionKey) ? 1 : 0);
    return { ...party, hue };
  }, [agentName, hueFor, sessions]);

  const startCallForRequest = useCallback((request: CallRequest, mode: 'answer' | 'call-back') => {
    const identity = describeCallingAgent(request.agentId);
    setVoiceCallTarget({
      sessionKey: request.sessionKey,
      agentId: request.agentId,
      agentName: identity.name,
      agentHue: identity.hue,
      direction: mode === 'answer' ? 'incoming' : 'outgoing',
      openingContext: mode === 'answer'
        ? buildIncomingCallOpening(request.reason)
        : buildCallBackOpening(request.reason),
      callRequestId: request.id,
    });
  }, [describeCallingAgent]);

  const handleIncomingAnswered = useCallback((request: CallRequest) => {
    startCallForRequest(request, 'answer');
  }, [startCallForRequest]);

  const incomingCalls = useIncomingCalls({ onAnswered: handleIncomingAnswered });
  const { dismissMissed, handleServerEvent: handleCallEvent } = incomingCalls;
  const scratchpad = useScratchpad(Boolean(voiceCallTarget || incomingCalls.incoming));
  const handleServerEvent = useCallback((event: ServerEvent) => {
    handleCallEvent(event);
    notesStore.handleServerEvent(event);
  }, [handleCallEvent]);
  const handleCallBack = useCallback((request: CallRequest) => {
    startCallForRequest(request, 'call-back');
    void dismissMissed(request.id);
  }, [dismissMissed, startCallForRequest]);
  const incomingCall = incomingCalls.incoming;
  const incomingRinging = incomingCall?.request.state === 'ringing' && !incomingCall.notice;
  const incomingCaller = incomingCall ? describeCallingAgent(incomingCall.request.agentId) : null;
  const describeMissedCaller = useCallback(
    (request: CallRequest) => describeCallingAgent(request.agentId),
    [describeCallingAgent],
  );

  // Browsers keep audio locked until a gesture; unlock it early so a call can ring.
  useEffect(() => {
    void import('@/features/calls/tones').then((m) => m.primeCallAudio());
  }, []);

  // Settings state
  const {
    soundEnabled, toggleSound, uiSoundVolume, setUiSoundVolume,
    ttsProvider, ttsModel, setTtsProvider, setTtsModel,
    sttProvider, setSttProvider, sttInputMode, setSttInputMode, sttModel, setSttModel,
    wakeWordEnabled, handleToggleWakeWord, handleWakeWordState,
    liveTranscriptionPreview, toggleLiveTranscriptionPreview,
    panelRatio, setPanelRatio,
    theme, setTheme, setFont,
    kanbanVisible,
    modelsVisible,
    commandPaletteButtonVisible,
    performanceMode,
    showSystemResources,
  } = useSettings();

  const night = theme === 'workbench-night';

  // Connection management (extracted hook)
  const {
    dialogOpen,
    editableUrl, setEditableUrl,
    officialUrl,
    editableToken, setEditableToken,
    handleConnect, handleReconnect, cancelAutoConnect,
    serverSideAuth,
  } = useConnectionManager();

  // Recent file change events for the tree and the Config tab, oldest first. A list, not the latest one: changes
  // that land together (an agent's new folder and its first file) would otherwise leave only the last.
  // Sequence keeps repeated same-path updates visible.
  const [fileChanges, setFileChanges] = useState<FileTreeChangeEvent[]>([]);
  const [revealRequest, setRevealRequest] = useState<{
    id: number;
    path: string;
    kind: 'file' | 'directory';
    agentId: string;
  } | null>(null);
  const fileTreeChangeSequenceRef = useRef(0);

  const initialCompactLayout = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches;
  const initialDesktopFileBrowserCollapsed = (() => {
    try {
      const saved = localStorage.getItem('nerve-file-tree-collapsed');
      if (saved !== null) return saved === 'true';
    } catch {
      // ignore storage errors and fall back to desktop default
    }

    return false;
  })();

  // File browser collapse state for mobile optimization
  const [fileBrowserCollapsed, setFileBrowserCollapsedState] = useState(() => (
    initialCompactLayout ? true : initialDesktopFileBrowserCollapsed
  ));
  const [desktopFileBrowserCollapsed, setDesktopFileBrowserCollapsed] = useState(initialDesktopFileBrowserCollapsed);

  // Responsive layout state (chat-first on smaller viewports)
  const [isCompactLayout, setIsCompactLayout] = useState(initialCompactLayout);

  const persistDesktopFileBrowserCollapsed = useCallback((collapsed: boolean) => {
    setDesktopFileBrowserCollapsed(collapsed);

    try {
      localStorage.setItem('nerve-file-tree-collapsed', String(collapsed));
    } catch {
      // ignore storage errors
    }
  }, []);

  const setFileBrowserCollapsed = useCallback((nextCollapsed: boolean | ((prev: boolean) => boolean)) => {
    setFileBrowserCollapsedState(prevCollapsed => {
      const resolvedCollapsed = typeof nextCollapsed === 'function'
        ? nextCollapsed(prevCollapsed)
        : nextCollapsed;

      if (!isCompactLayout) {
        persistDesktopFileBrowserCollapsed(resolvedCollapsed);
      }

      return resolvedCollapsed;
    });
  }, [isCompactLayout, persistDesktopFileBrowserCollapsed]);

  /** Toggle file browser collapse state (mobile). */
  const handleToggleFileBrowser = useCallback(() => {
    setFileBrowserCollapsed(prev => !prev);
  }, [setFileBrowserCollapsed]);

  const workspaceAgentId = useMemo(
    () => getListedWorkspaceAgentId(currentSession, sessions, defaultSessionKey),
    [currentSession, sessions, defaultSessionKey],
  );
  // The phone drawer unmounts on close. Keep its last listings with this signed-in app.
  const [treeCache] = useState(() => new RecentWorkspaces<TreeSnapshot>());
  useEffect(() => {
    if (connectionState === 'disconnected' || connectionState === 'connecting') treeCache.clear();
  }, [connectionState, treeCache]);
  // Any room of the workspace's agent family at work lights the file it touches, not only the open chat.
  const workspaceAgentRunning = useMemo(
    () => isGenerating || sessions.some((session) => (
      getRootAgentId(getSessionKey(session)) === workspaceAgentId
      && sessionPaneState(session, { busyState, agentStatus }) === 'live'
    )),
    [isGenerating, sessions, workspaceAgentId, busyState, agentStatus],
  );

  // File browser state
  const {
    openFiles, activeTab, setActiveTab: selectTab,
    openFile: openTab, closeFile, updateContent, saveFile, reloadFile, resyncOpenFiles,
    handleFileChanged, ignorePathChange, dismissDiskChange, remapOpenPaths, closeOpenPathsByPrefix,
    hasDirtyFiles, hasAnyDirtyFiles = hasDirtyFiles, tabLimitDialog, saveAllDirtyFiles, discardAllDirtyFiles, discardDirtyFilesFor,
  } = useOpenFiles(workspaceAgentId);

  // A link resolves asynchronously. Selecting another tab, a tree item or a newer
  // link while it resolves takes precedence, even if the new selection is Chat.
  const pendingLink = useRef(0);
  const [linkNotice, setLinkNotice] = useState<{ path: string; agentId: string; error?: string } | null>(null);
  const cancelLink = useCallback(() => {
    pendingLink.current++;
    setLinkNotice(null);
  }, []);
  const setActiveTab = useCallback((id: string) => {
    cancelLink();
    selectTab(id);
  }, [cancelLink, selectTab]);
  const openFile = useCallback((path: string, options?: { reveal?: boolean }) => {
    cancelLink();
    if (night && isCompactLayout) setFileBrowserCollapsed(true);
    // Kept here and not in the panel, which is gone on a phone by now: it shows the file when it opens again.
    if (options?.reveal) setRevealRequest({ id: nextOpenRequestNonce(), path, kind: 'file', agentId: workspaceAgentId });
    return openTab(path);
  }, [cancelLink, isCompactLayout, night, openTab, setFileBrowserCollapsed, workspaceAgentId]);
  const dropRevealRequest = useCallback((id: number) => {
    setRevealRequest((current) => (current?.id === id ? null : current));
  }, []);
  const revealFolder = useCallback((path: string) => {
    cancelLink();
    setFileBrowserCollapsed(false);
    setRevealRequest({ id: nextOpenRequestNonce(), path, kind: 'directory', agentId: workspaceAgentId });
  }, [cancelLink, setFileBrowserCollapsed, workspaceAgentId]);

  const [pendingWorkspaceSwitch, setPendingWorkspaceSwitch] = useState<PendingWorkspaceSwitch | null>(null);
  const pendingWorkspaceSwitchRef = useRef<PendingWorkspaceSwitch | null>(null);
  const [workspaceSwitchAction, setWorkspaceSwitchAction] = useState<'save' | 'discard' | null>(null);
  const workspaceSwitchActionRef = useRef<'save' | 'discard' | null>(null);
  const [workspaceSwitchError, setWorkspaceSwitchError] = useState<string | null>(null);
  const [tabClose, setTabClose] = useState<{
    agentId: string;
    path: string;
    phase: 'confirm' | 'saving' | 'failed';
  } | null>(null);
  if (tabClose && tabClose.agentId !== workspaceAgentId) setTabClose(null);
  const tabCloseSaving = tabClose?.phase === 'saving';
  const workspaceEpoch = useRef(0);
  const committedFiles = useRef(openFiles);
  useLayoutEffect(() => { committedFiles.current = openFiles; }, [openFiles]);
  // Even a round trip back to the same agent opens a different set of tabs.
  useLayoutEffect(() => () => { workspaceEpoch.current += 1; }, [workspaceAgentId]);

  useEffect(() => () => {
    const pending = pendingWorkspaceSwitchRef.current;
    pendingWorkspaceSwitchRef.current = null;
    pending?.resolve(false);
  }, []);

  // The browser asks before a reload or close would drop unsaved edits; the files reopen from disk, not from the edits.
  useEffect(() => {
    if (!hasAnyDirtyFiles) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasAnyDirtyFiles]);

  // A save that meets a newer version on disk, or fails for another reason, raises the tab's own notice (see
  // useOpenFiles), so nothing to show here.
  const handleSaveFile = useCallback((filePath: string) => {
    void saveFile(filePath, { reportFailure: true });
  }, [saveFile]);

  // Keep mine on that notice: the tab's edits replace the version on disk.
  const handleOverwriteFile = useCallback((filePath: string) => {
    void saveFile(filePath, { overwrite: true, reportFailure: true });
  }, [saveFile]);

  // Single file.changed handler, feeds both open files and tree refresh.
  const onFileChanged = useCallback((path: string, targetAgentId: string) => {
    handleFileChanged(path, targetAgentId);
    const change = { path, agentId: targetAgentId, sequence: ++fileTreeChangeSequenceRef.current };
    setFileChanges((prev) => [...prev, change].slice(-MAX_RECENT_FILE_CHANGES));
  }, [handleFileChanged]);

  // The event stream is back after a drop: file changes sent meanwhile are lost, so read the open tabs and the tree again.
  const [fileTreeResyncRequest, setFileTreeResyncRequest] = useState(0);
  const onServerReconnect = useCallback(() => {
    resyncOpenFiles();
    setFileTreeResyncRequest((request) => request + 1);
  }, [resyncOpenFiles]);

  // View mode state (attention | chat | kanban | models), persisted to localStorage
  const [viewMode, setViewModeRaw] = useState<ViewMode>(() => readInitialViewMode(kanbanVisible, modelsVisible));
  useLayoutEffect(() => cancelLink, [cancelLink, workspaceAgentId, viewMode, night]);
  // On a cold Chat opening, off-screen reads and sound downloads compete with
  // the gateway handshake and first messages. Never pause them on later switches.
  const [openingChat, setOpeningChat] = useState(() => viewMode === 'chat');
  if (openingChat && (viewMode !== 'chat' || historyLoaded || sessionsReady || dialogOpen)) {
    setOpeningChat(false);
  }
  useEffect(() => {
    if (!openingChat) return;
    // A stalled gateway must not hold up the rest of the app indefinitely.
    const timer = setTimeout(() => setOpeningChat(false), 3500);
    return () => clearTimeout(timer);
  }, [openingChat]);
  useEffect(() => {
    if (!openingChat && uiSoundVolume > 0) warmSounds();
  }, [openingChat, uiSoundVolume]);
  const [backgroundCronCount, setBackgroundCronCount] = useState<number | null | undefined>(null);
  // Attention stays mounted once it has been shown, so its scroll and frozen order survive a visit elsewhere
  const [attentionMounted, setAttentionMounted] = useState(() => viewMode === 'attention');
  const [chatMounted, setChatMounted] = useState(() => viewMode === 'chat');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const [topBarDashboardNeeded, setTopBarDashboardNeeded] = useState(false);
  if (viewMode === 'chat' && !chatMounted) setChatMounted(true);
  // Models stays mounted once shown, so changes nobody saved yet survive a visit elsewhere
  const [modelsMounted, setModelsMounted] = useState(() => viewMode === 'models');
  if (viewMode === 'models' && !modelsMounted) setModelsMounted(true);
  const [unsavedModels, setUnsavedModels] = useState(0);
  const [modelsRequest, setModelsRequest] = useState<OpenSettingsRequest | null>(null);
  // The view reads and writes the gateway's config: one that lists its methods without them has none to offer
  const modelsAbsent = useGatewayLacks('config.get', 'config.patch', 'models.list', 'sessions.describe');
  const canShowModels = modelsVisible && !modelsAbsent;
  const showsModels = viewMode === 'models' && canShowModels;
  if (paletteOpen && !paletteMounted) setPaletteMounted(true);
  const [usageOpen, setUsageOpen] = useState(false);
  const handleTopBarPanelChange = useCallback((panel: 'usage' | 'sessions' | 'workspace' | null) => {
    setUsageOpen(panel === 'usage');
    if (panel === 'workspace') setTopBarDashboardNeeded(true);
  }, []);

  // Dashboard data (extracted hook) — single SSE connection handles all events.
  // On compact Desk boot, memories and workspace are off-screen until Chat or the workspace drawer opens.
  const { memories, memoriesLoading, memoriesFailed, tokenData, tokenRange, setTokenRange, remoteWorkspace, refreshMemories } = useDashboardData({
    agentId: workspaceAgentId,
    onFileChanged,
    onServerEvent: handleServerEvent,
    onReconnect: onServerReconnect,
    enabled: !isCompactLayout || chatMounted || topBarDashboardNeeded,
    usageOpen,
  });

  // UI state
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Set when Settings opens targeting a specific tab (Host or Connection); each request increments id.
  const [settingsFocus, setSettingsFocus] = useState<{ id: number; section: 'host' | 'advanced' } | null>(null);
  const [booted, setBooted] = useState(false);
  const [isMobileTopBarHidden, setIsMobileTopBarHidden] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState<number | null>(null);
  const topBarContainerRef = useRef<HTMLDivElement>(null);
  const [desktopRightPanelWidth, setDesktopRightPanelWidth] = useState<number | null>(null);
  const chatPanelRef = useRef<ChatPanelHandle>(null);
  const pendingAddToChatRef = useRef<Array<{
    path: string;
    kind: 'file' | 'directory';
    agentId: string;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>>([]);
  const attachChatPanelRef = useCallback((handle: ChatPanelHandle | null) => {
    chatPanelRef.current = handle;
    if (handle && pendingAddToChatRef.current.length > 0) {
      const queued = pendingAddToChatRef.current.splice(0);
      for (const item of queued) {
        Promise.resolve(handle.addWorkspacePath(item.path, item.kind, item.agentId))
          .then(item.resolve, item.reject);
      }
    }
  }, []);
  const handleAddToChat = useCallback((path: string, kind: 'file' | 'directory', agentId?: string): Promise<void> => {
    const targetAgentId = agentId ?? workspaceAgentId;
    if (chatPanelRef.current) {
      return Promise.resolve(chatPanelRef.current.addWorkspacePath(path, kind, targetAgentId));
    }
    return new Promise<void>((resolve, reject) => {
      pendingAddToChatRef.current.push({ path, kind, agentId: targetAgentId, resolve, reject });
    });
  }, [workspaceAgentId]);

  // Gateway restart
  const {
    showGatewayRestartConfirm,
    gatewayRestarting,
    gatewayRestartNotice,
    handleGatewayRestart,
    cancelGatewayRestart,
    confirmGatewayRestart,
    dismissNotice,
  } = useGatewayRestart({ onRestarted: retryNow });

  // Command palette / dialog state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<{ query: string; message: ChatMsg; room: string; nonce: number } | null>(null);
  if (searchTarget && (!night || !searchOpen || searchTarget.room !== currentSession)) {
    setSearchTarget(null);
    setSearchOpen(false);
  }
  const [spawnDialogOpen, setSpawnDialogOpen] = useState(false);
  // Set when an item opened from the brief; hardware back returns to the Desk while it is set
  const [cameFromAttention, setCameFromAttention] = useState(false);
  const [taskVisit, setTaskVisit] = useState<{ id: string; session: string | null; filters: KanbanFilters } | null>(null);
  const returningFromRun = night && kanbanVisible && viewMode === 'chat' && taskVisit?.session === currentSession;
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [pendingProposalId, setPendingProposalId] = useState<string | null>(null);
  // A Create task request from the palette, kept until Tasks has mounted and opened its dialog.
  const [pendingCreateTask, setPendingCreateTask] = useState<number | null>(null);
  // Only an explicit link may open Tasks while its chip is hidden.
  const [forcedKanbanView, setForcedKanbanView] = useState(viewMode === 'kanban' && !kanbanVisible);
  const [workspaceFocusRequest, setWorkspaceFocusRequest] = useState<{
    tab: TabId; cronId?: string; memory?: { agent: string; item: Memory }; nonce: number;
  } | null>(null);
  if (workspaceFocusRequest?.memory && (!night || workspaceFocusRequest.memory.agent !== workspaceAgentId)) {
    setWorkspaceFocusRequest(null);
  }
  const [topBarPanelRequest, setTopBarPanelRequest] = useState<{ panel: 'workspace'; nonce: number } | null>(null);
  const [openBeads, setOpenBeads] = useState<OpenBeadTab[]>([]);
  const setViewMode = useCallback((mode: ViewMode, options: { force?: boolean } = {}) => {
    const force = options.force === true;
    const nextMode = (mode === 'kanban' && !kanbanVisible && !force) || (mode === 'models' && !canShowModels) ? 'chat' : mode;
    const applyMode = () => {
      setViewModeRaw(nextMode);
      if (nextMode === 'attention') setAttentionMounted(true);
      setForcedKanbanView(force && nextMode === 'kanban' && !kanbanVisible);
    };
    // The view switch is a view transition (the lifted chip slides across its track, the room
    // cross-fades) where the browser supports it and the operator has not asked for reduced motion
    const doc = document as Document & { startViewTransition?: (update: () => void) => unknown };
    const reduceMotion = performanceMode || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (typeof doc.startViewTransition === 'function' && !reduceMotion) {
      doc.startViewTransition(() => { flushSync(applyMode); });
    } else {
      applyMode();
    }

    // Full-area views (Attention, Tasks, Models) close the compact file drawer
    if (nextMode !== 'chat' && isCompactLayout) {
      setFileBrowserCollapsed(true);
    }

    saveViewMode(nextMode);
  }, [canShowModels, isCompactLayout, kanbanVisible, performanceMode, setFileBrowserCollapsed]);
  /** A view the operator chose directly (a view chip or the palette): the trip from the brief is over. */
  const chooseViewMode = useCallback((mode: ViewMode, options: { force?: boolean } = {}) => {
    setTaskVisit(null);
    setCameFromAttention(false);
    setViewMode(mode, options);
  }, [setViewMode]);
  const backToAttention = useCallback(() => {
    setTaskVisit(null);
    setCameFromAttention(false);
    setViewMode('attention');
  }, [setViewMode]);

  const backToTask = useCallback(() => {
    if (!taskVisit || !kanbanVisible) return;
    setPendingTaskId(taskVisit.id);
    // Restore the board filters without arming Back for a second round trip.
    setTaskVisit({ ...taskVisit, session: null });
    setViewMode('kanban');
  }, [kanbanVisible, taskVisit, setViewMode]);

  // Android hardware back, in closing order. Nested drawers and dialogs register
  // themselves; here the compact file drawer and the search bar yield first, then the
  // one-time return path to Attention, then a full-area view goes back to Chat.
  useBackHandler(isCompactLayout && viewMode === 'chat' && !fileBrowserCollapsed, () => setFileBrowserCollapsed(true));
  // Search lives in the Chat pane, so it takes back only while Chat shows; left open
  // under Attention or Tasks it is hidden and must not swallow the first back press.
  useBackHandler(searchOpen && viewMode === 'chat', () => setSearchOpen(false));
  useBackHandler(returningFromRun, backToTask, BACK_PRIORITY_RETURN + 1);
  useBackHandler(cameFromAttention && viewMode !== 'attention', backToAttention, BACK_PRIORITY_RETURN);
  useBackHandler(viewMode !== 'chat', () => setViewMode('chat'), BACK_PRIORITY_VIEW);

  // An entry link (a shared session, task or Attention URL) is read once App mounts,
  // which is after the auth gate has let this operator in. It is taken in a layout
  // effect, which runs before any passive effect of the same commit: the address bar is
  // clean before a back handler (a saved Attention view, say) pushes its guard entry,
  // so back cannot restore the link and a reload cannot replay it. The ref takes it
  // once per App instance, so StrictMode's effect replay cannot read the cleaned URL
  // and replace the link with null before the routing effect below applies it.
  const [deepLink, setDeepLink] = useState<AppDeepLink | null>(null);
  const deepLinkTakenRef = useRef(false);
  useLayoutEffect(() => {
    if (deepLinkTakenRef.current) return;
    deepLinkTakenRef.current = true;
    const link = takeAppDeepLink();
    if (!link) return;
    const view = directView(link);
    if (view) saveViewMode(view);
    else setDeepLink(link);
  }, []);
  const openTaskInBoard = useCallback((taskId: string, options: { force?: boolean } = {}) => {
    setTaskVisit(null);
    setPendingTaskId(taskId);
    setViewMode('kanban', options);
  }, [setViewMode]);
  const [chatLinks, setChatLinks] = useState<{ agentId: string; config: ChatPathLinksConfig } | null>(null);
  const { prefixes: chatPathLinkPrefixes, aliases: chatPathLinkAliases } =
    chatLinks?.agentId === workspaceAgentId ? chatLinks.config : DEFAULT_CHAT_PATH_LINKS_CONFIG;
  const [addToChatEnabled, setAddToChatEnabled] = useState(false);

  useEffect(() => {
    if (!workspaceAgentId) return;
    const params = new URLSearchParams({ agentId: workspaceAgentId });
    const controller = new AbortController();

    void fetchGatewayRoute(`/api/workspace/chatPathLinks?${params.toString()}`, { signal: controller.signal }, workspaceFilesRouteKey(workspaceAgentId))
      .then(async (res) => {
        if (!res.ok) return DEFAULT_CHAT_PATH_LINKS_CONFIG;
        const data = await res.json() as { ok: boolean; content?: string };
        return data.ok && data.content ? parseChatPathLinksConfig(data.content) : DEFAULT_CHAT_PATH_LINKS_CONFIG;
      })
      .catch(() => DEFAULT_CHAT_PATH_LINKS_CONFIG)
      .then(config => {
        if (controller.signal.aborted) return;
        setChatLinks(config === DEFAULT_CHAT_PATH_LINKS_CONFIG ? null : { agentId: workspaceAgentId, config });
      });

    return () => controller.abort();
  }, [workspaceAgentId]);

  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: number | null = null;
    let attempts = 0;
    const maxAttempts = 3;

    const loadUploadConfig = () => {
      attempts += 1;

      void fetch('/api/upload-config', { signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (controller.signal.aborted) return;

          if (data) {
            setAddToChatEnabled(Boolean(data.fileReferenceEnabled));
            return;
          }

          if (attempts >= maxAttempts) {
            setAddToChatEnabled(false);
            return;
          }

          retryTimer = window.setTimeout(loadUploadConfig, 1000);
        })
        .catch(() => {
          if (controller.signal.aborted) return;

          if (attempts >= maxAttempts) {
            setAddToChatEnabled(false);
            return;
          }

          retryTimer = window.setTimeout(loadUploadConfig, 1000);
        });
    };

    loadUploadConfig();

    return () => {
      controller.abort();
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
    };
  }, []);

  useEffect(() => {
    if (kanbanVisible && forcedKanbanView) {
      setForcedKanbanView(false);
      return;
    }
    if (kanbanVisible || forcedKanbanView || viewMode !== 'kanban') return;
    setViewMode('chat');
  }, [forcedKanbanView, kanbanVisible, setViewMode, viewMode]);

  // Models leaves with its chip: hidden in Settings, or a new connection to a gateway without it
  useEffect(() => {
    if (viewMode === 'models' && !canShowModels) setViewMode('chat');
  }, [canShowModels, setViewMode, viewMode]);

  const openBeadId = useCallback((target: BeadLinkTarget) => {
    const normalizedBeadId = target.beadId.trim();
    if (!normalizedBeadId) return;

    const normalizedTarget: BeadLinkTarget = {
      beadId: normalizedBeadId,
      explicitTargetPath: target.explicitTargetPath?.trim() || undefined,
      currentDocumentPath: target.currentDocumentPath?.trim() || undefined,
      workspaceAgentId: target.workspaceAgentId?.trim() || workspaceAgentId,
    };

    const tabId = buildBeadTabId(normalizedTarget);
    setOpenBeads((prev) => {
      if (prev.some((bead) => bead.id === tabId)) return prev;
      return [...prev, {
        id: tabId,
        beadId: normalizedBeadId,
        name: normalizedBeadId,
        explicitTargetPath: normalizedTarget.explicitTargetPath,
        currentDocumentPath: normalizedTarget.currentDocumentPath,
        workspaceAgentId: normalizedTarget.workspaceAgentId,
      }];
    });
    setActiveTab(tabId);
  }, [setActiveTab, workspaceAgentId]);

  const visibleOpenBeads = useMemo(() => openBeads.filter((bead) => {
    const beadWorkspaceAgentId = bead.workspaceAgentId?.trim() || workspaceAgentId;
    return beadWorkspaceAgentId === workspaceAgentId;
  }), [openBeads, workspaceAgentId]);

  useEffect(() => {
    if (!activeTab.startsWith('bead:')) return;
    if (visibleOpenBeads.some((bead) => bead.id === activeTab)) return;
    setActiveTab('chat');
  }, [activeTab, setActiveTab, visibleOpenBeads]);

  // Closing a file tab with unsaved edits asks first; every close of a file tab goes through here.
  const closeWorkspaceTab = useCallback((tabId: string) => {
    if (tabId.startsWith('bead:')) {
      setOpenBeads((prev) => prev.filter((bead) => bead.id !== tabId));
      if (activeTab === tabId) {
        setActiveTab('chat');
      }
      return;
    }

    const path = tabFilePath(tabId);
    if (!path) return;
    if (openFiles.some((file) => file.path === path && file.dirty)) {
      setTabClose({ agentId: workspaceAgentId, path, phase: 'confirm' });
      return;
    }

    closeFile(path);
  }, [activeTab, closeFile, openFiles, setActiveTab, workspaceAgentId]);

  const pendingTabClose = tabClose && tabClose.agentId === workspaceAgentId
    ? openFiles.find((file) => file.path === tabClose.path && file.dirty)
    : undefined;

  const handleCancelTabClose = useCallback(() => {
    if (tabCloseSaving) return;
    setTabClose(null);
  }, [tabCloseSaving]);

  const handleDiscardTabClose = useCallback(() => {
    if (tabCloseSaving || !pendingTabClose) return;
    closeFile(pendingTabClose.path);
    setTabClose(null);
  }, [closeFile, pendingTabClose, tabCloseSaving]);

  // The tab closes only once the save has gone through. A save that meets a newer version on disk raises
  // its notice on the tab, so the dialog steps aside and brings that tab forward. Any other failure
  // keeps the dialog open, saying so, to retry, discard or cancel.
  const handleSaveTabClose = useCallback(async () => {
    if (tabCloseSaving || !tabClose || !pendingTabClose) return;
    const { path, content } = pendingTabClose;
    const epoch = workspaceEpoch.current;
    setTabClose({ ...tabClose, phase: 'saving' });
    const result = await saveFile(path);
    if (epoch !== workspaceEpoch.current) return;
    if (result.ok) {
      if (committedFiles.current.some(file => file.path === path && file.content === content)) closeFile(path);
      setTabClose(null);
    } else if (result.conflict) {
      setActiveTab(fileTabId(path));
      setTabClose(null);
    } else {
      setTabClose({ ...tabClose, phase: 'failed' });
    }
  }, [closeFile, pendingTabClose, saveFile, setActiveTab, tabClose, tabCloseSaving]);

  const openWorkspacePath = useCallback(async (targetPath: string, basePath?: string) => {
    const epoch = workspaceEpoch.current;
    const request = ++pendingLink.current;
    const params = new URLSearchParams({ path: targetPath, agentId: workspaceAgentId });
    if (!workspaceAgentId) return;
    if (basePath) {
      params.set('relativeTo', basePath);
    }
    const notice = { agentId: workspaceAgentId, path: targetPath };
    const stale = () => epoch !== workspaceEpoch.current || request !== pendingLink.current;
    if (night) setLinkNotice(null);
    const timer = night ? setTimeout(() => {
      if (!stale()) setLinkNotice(notice);
    }, 120) : undefined;
    const res = await fetch(`/api/files/resolve?${params.toString()}`).catch(() => null);
    const data = await res?.json().catch(() => null) as {
      ok?: boolean;
      path?: string;
      type?: 'file' | 'directory';
      binary?: boolean;
    } | null;

    clearTimeout(timer);
    if (stale()) return;
    if (!res?.ok || !data?.ok || !data.path || !data.type) {
      if (night) setLinkNotice({ ...notice, error: 'Could not open' });
      return;
    }

    if (night) setLinkNotice(data.binary && !isRawAssetFile(data.path)
      ? { ...notice, error: 'No preview for binary file' } : null);
    const canOpen = data.type === 'file' && (!data.binary || isRawAssetFile(data.path));
    if (!night || !isCompactLayout || !canOpen) setFileBrowserCollapsed(false);
    setRevealRequest({ id: nextOpenRequestNonce(), path: data.path, kind: data.type, agentId: workspaceAgentId });

    if (canOpen) {
      await openFile(data.path);
    }
  }, [isCompactLayout, night, openFile, setFileBrowserCollapsed, workspaceAgentId]);

  const toggleMobileTopBar = useCallback(() => {
    setIsMobileTopBarHidden((prev) => !prev);
  }, []);

  // Build command list with stable references
  const openSettings = useCallback(() => {
    setSettingsFocus(null);
    setSettingsOpen(true);
  }, []);
  const openConnectionSettings = useCallback(() => {
    setSettingsFocus((prev) => ({ id: (prev?.id ?? 0) + 1, section: 'advanced' }));
    setSettingsOpen(true);
  }, []);
  const openHostSettings = useCallback(() => {
    setSettingsFocus((prev) => ({ id: (prev?.id ?? 0) + 1, section: 'host' }));
    setSettingsOpen(true);
  }, []);
  const openSearch = useCallback(() => {
    setActiveTab('chat');
    chooseViewMode('chat');
    setSearchOpen(true);
  }, [chooseViewMode, setActiveTab]);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsFocus(null);
  }, []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);

  const createAgentAbsent = useGatewayLacks('agents.create');
  const subagentAbsent = useSubagentSpawnAbsent();
  const spawnAbsent = createAgentAbsent && subagentAbsent;
  const resetAbsent = useGatewayLacks('sessions.reset');

  const openSpawnDialog = useCallback(() => {
    if (!spawnAbsent) setSpawnDialogOpen(true);
  }, [spawnAbsent]);

  const openToday = useCallback(() => {
    jumpAttention('today');
    chooseViewMode('attention');
  }, [chooseViewMode]);

  const openCreateTask = useCallback(() => {
    chooseViewMode('kanban');
    setPendingCreateTask(nextOpenRequestNonce());
  }, [chooseViewMode]);

  const staticCommands = useMemo(() => {
    const all = createCommands({
      onNewSession: openSpawnDialog,
      onResetSession: handleReset,
      onToggleSound: toggleSound,
      onSettings: openConnectionSettings,
      onSearch: openSearch,
      onAbort: intervention?.canStop ? handleAbort : undefined,
      onSetTheme: setTheme,
      onSetFont: setFont,
      onTtsProviderChange: setTtsProvider,
      onToggleWakeWord: handleToggleWakeWord,
      onOpenSettings: openSettings,
      onRefreshSessions: refreshSessions,
      onRefreshMemory: refreshMemories,
      onSetViewMode: chooseViewMode,
      onOpenToday: openToday,
      onCreateTask: openCreateTask,
      canShowKanban: kanbanVisible,
      canShowModels,
    });
    if (!spawnAbsent && !resetAbsent) return all;
    return all.filter((cmd) => {
      if (spawnAbsent && cmd.id === 'new-session') return false;
      if (resetAbsent && cmd.id === 'reset') return false;
      return true;
    });
  }, [openSpawnDialog, handleReset, toggleSound, handleAbort, intervention?.canStop, openConnectionSettings, openSettings, openSearch,
    setTheme, setFont, setTtsProvider, handleToggleWakeWord,
    refreshSessions, refreshMemories, chooseViewMode, openToday, openCreateTask, kanbanVisible, canShowModels, spawnAbsent, resetAbsent]);

  // Keyboard shortcut handlers with useCallback
  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleCtrlC = useCallback(() => {
    // Ctrl+C stops a reply only on Apple keyboards, where copy is Cmd+C. On Windows and Linux
    // Ctrl+C is copy, so it never stops a run there; Escape and the stop button do.
    const copyIsCmdC = /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent || '');
    if (viewMode === 'chat' && !isModalDialogOpen() && isGenerating && intervention?.canStop && copyIsCmdC) {
      handleAbort();
    }
  }, [viewMode, isGenerating, intervention?.canStop, handleAbort]);
  const toggleSearch = useCallback(() => setSearchOpen(prev => !prev), []);
  const handleEscape = useCallback(() => {
    if (paletteOpen) {
      setPaletteOpen(false);
    } else if (viewMode !== 'chat') {
      // Attention and Tasks hide the chat: Escape there leaves its search and its run alone.
    } else if (searchOpen) {
      setSearchOpen(false);
    } else if (isGenerating && intervention?.canStop) {
      handleAbort();
    }
  }, [paletteOpen, viewMode, searchOpen, isGenerating, intervention?.canStop, handleAbort]);

  const handleToggleCapture = useCallback(() => {
    setPaletteOpen(false);
    scratchpad.toggleCapture();
  }, [scratchpad]);

  // Get current session's context usage for StatusBar
  const currentSessionData = useMemo(() => {
    return sessions.find(s => getSessionKey(s) === currentSession);
  }, [sessions, currentSession]);

  // The compact preview is a native modal: a call or a new note drawn outside it could not be used.
  const canvas = useCanvas(currentSession, currentSessionData?.sessionId, viewMode === 'chat',
    isCompactLayout && (scratchpad.captureOpen || Boolean(incomingCall || voiceCallTarget)), workspaceAgentId);
  const preview = canvas.visible ? <CanvasPanel key={JSON.stringify([canvas.agentId, canvas.path])} path={canvas.path} agentId={canvas.agentId} compact={isCompactLayout} close={canvas.close} /> : null;
  const contextTokens = currentSessionData?.totalTokens;
  const contextLimit = currentSessionData?.contextTokens || getContextLimit(model);

  const getWorkspaceSwitchLabel = useCallback((sessionKey: string) => {
    const targetSession = sessions.find((session) => getSessionKey(session) === sessionKey);
    if (targetSession) {
      return getSessionDisplayLabel(targetSession, agentName);
    }

    const targetAgentId = getWorkspaceAgentId(sessionKey);
    return targetAgentId === 'main' ? `${agentName} (main)` : `Agent ${targetAgentId}`;
  }, [agentName, sessions]);

  const requestWorkspaceTransition = useCallback((
    targetSessionKey: string,
    targetLabel: string,
    execute: () => Promise<void>,
    // Removing the current workspace's agent leaves it for good: guard whenever it is dirty.
    options: { removingAgentId?: string } = {},
  ) => {
    const guard = options.removingAgentId
      ? hasDirtyFiles
      : shouldGuardWorkspaceSwitch(currentSession, targetSessionKey, hasDirtyFiles);
    if (!guard) {
      return execute().then(() => true);
    }

    if (workspaceSwitchActionRef.current !== null) {
      return Promise.resolve(false);
    }

    if (pendingWorkspaceSwitchRef.current) {
      pendingWorkspaceSwitchRef.current.resolve(false);
      pendingWorkspaceSwitchRef.current = null;
    }

    setWorkspaceSwitchAction(null);
    setWorkspaceSwitchError(null);

    return new Promise<boolean>((resolve, reject) => {
      const nextSwitch: PendingWorkspaceSwitch = {
        targetLabel,
        removingAgentId: options.removingAgentId,
        execute,
        resolve,
        reject,
      };
      pendingWorkspaceSwitchRef.current = nextSwitch;
      setPendingWorkspaceSwitch(nextSwitch);
    });
  }, [currentSession, hasDirtyFiles]);

  const handleCancelWorkspaceSwitch = useCallback(() => {
    if (workspaceSwitchActionRef.current || !pendingWorkspaceSwitchRef.current) return;

    const pendingSwitch = pendingWorkspaceSwitchRef.current;
    pendingWorkspaceSwitchRef.current = null;
    pendingSwitch.resolve(false);
    setPendingWorkspaceSwitch(null);
    setWorkspaceSwitchAction(null);
    setWorkspaceSwitchError(null);
  }, []);

  const handleSaveAndSwitch = useCallback(async () => {
    if (!pendingWorkspaceSwitchRef.current || workspaceSwitchActionRef.current) return;

    const pendingSwitch = pendingWorkspaceSwitchRef.current;
    workspaceSwitchActionRef.current = 'save';
    setWorkspaceSwitchAction('save');
    setWorkspaceSwitchError(null);

    const result = await saveAllDirtyFiles();
    if (!result.ok) {
      workspaceSwitchActionRef.current = null;
      setWorkspaceSwitchAction(null);
      setWorkspaceSwitchError(buildWorkspaceSwitchErrorMessage(result));
      return;
    }

    try {
      await pendingSwitch.execute();
      if (pendingWorkspaceSwitchRef.current === pendingSwitch) {
        pendingWorkspaceSwitchRef.current = null;
      }
      pendingSwitch.resolve(true);
      setPendingWorkspaceSwitch(null);
      setWorkspaceSwitchError(null);
    } catch (error) {
      if (pendingWorkspaceSwitchRef.current === pendingSwitch) {
        pendingWorkspaceSwitchRef.current = null;
      }
      pendingSwitch.reject(error);
      setPendingWorkspaceSwitch(null);
      setWorkspaceSwitchError(null);
    } finally {
      workspaceSwitchActionRef.current = null;
      setWorkspaceSwitchAction(null);
    }
  }, [saveAllDirtyFiles]);

  const handleDiscardAndSwitch = useCallback(async () => {
    if (!pendingWorkspaceSwitchRef.current || workspaceSwitchActionRef.current) return;

    const pendingSwitch = pendingWorkspaceSwitchRef.current;
    workspaceSwitchActionRef.current = 'discard';
    setWorkspaceSwitchAction('discard');
    setWorkspaceSwitchError(null);
    // A removal can be refused; its agent's edits are dropped only once the gateway has accepted it.
    if (!pendingSwitch.removingAgentId) discardAllDirtyFiles();

    try {
      await pendingSwitch.execute();
      if (pendingSwitch.removingAgentId) discardDirtyFilesFor(pendingSwitch.removingAgentId);
      if (pendingWorkspaceSwitchRef.current === pendingSwitch) {
        pendingWorkspaceSwitchRef.current = null;
      }
      pendingSwitch.resolve(true);
      setPendingWorkspaceSwitch(null);
      setWorkspaceSwitchError(null);
    } catch (error) {
      if (pendingWorkspaceSwitchRef.current === pendingSwitch) {
        pendingWorkspaceSwitchRef.current = null;
      }
      pendingSwitch.reject(error);
      setPendingWorkspaceSwitch(null);
      setWorkspaceSwitchError(null);
    } finally {
      workspaceSwitchActionRef.current = null;
      setWorkspaceSwitchAction(null);
    }
  }, [discardAllDirtyFiles, discardDirtyFilesFor]);

  // A confirmed switch can finish saving before React commits the destination.
  // Select Chat only once useOpenFiles owns that workspace, preserving the old tab.
  const pendingChat = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (pendingChat.current !== currentSession || !workspaceAgentId) return;
    pendingChat.current = null;
    setActiveTab('chat');
  }, [currentSession, workspaceAgentId, setActiveTab]);

  const switchSession = useCallback((key: string, showChat = true) => (
    requestWorkspaceTransition(key, getWorkspaceSwitchLabel(key), async () => {
      const sameWorkspace = getWorkspaceAgentId(key) === workspaceAgentId;
      pendingChat.current = showChat && !sameWorkspace ? key : null;
      if (showChat && sameWorkspace) setActiveTab('chat');
      setCurrentSession(key);
    })
  ), [getWorkspaceSwitchLabel, requestWorkspaceTransition, setCurrentSession, setActiveTab, workspaceAgentId]);

  // Rows of the transcript keep this one, so it stays the same when the session list changes.
  const switchSessionRef = useRef(switchSession);
  useLayoutEffect(() => { switchSessionRef.current = switchSession; }, [switchSession]);
  const openAgentChat = useCallback((key: string) => { void switchSessionRef.current(key); }, []);

  const openTaskRun = useCallback(async (id: string, session: string, filters: KanbanFilters) => {
    if (!await switchSession(session, true)) return;
    setTaskVisit({ id, session, filters });
    setIsMobileTopBarHidden(false);
    setViewMode('chat');
  }, [switchSession, setViewMode]);

  // Picking a session (palette, Sessions list) from the brief or Tasks should show it, so leave the
  // full-area view once switched
  const pickSession = useCallback((key: string) => {
    void switchSession(key, night || viewMode !== 'chat').then((switched) => {
      if (!switched) return;
      setTaskVisit(null);
      if (viewMode !== 'chat') setViewMode('chat');
    });
  }, [switchSession, night, viewMode, setViewMode]);

  // The Sessions list draws an idle row once and keeps it, so it is handed one function for the life
  // of the page. That function calls the latest pickSession, which sees the files open now, the
  // current session and the view when it decides whether to ask before leaving unsaved edits.
  const pickSessionRef = useRef(pickSession);
  useEffect(() => { pickSessionRef.current = pickSession; }, [pickSession]);
  const handleSessionChange = useCallback((key: string) => pickSessionRef.current(key), []);

  // Open an item from the brief at its source. Tasks and proposals need the board, so they do
  // nothing while kanban is hidden (the brief does not offer them then).
  const openCronsTab = useCallback((cronId?: string) => {
    setViewMode('chat');
    const nonce = nextOpenRequestNonce();
    setWorkspaceFocusRequest({ tab: 'crons', cronId, nonce });
    if (isCompactLayout) {
      // The compact workspace panel opens from the top bar, so the bar must be on screen
      setIsMobileTopBarHidden(false);
      setTopBarPanelRequest({ panel: 'workspace', nonce });
    }
  }, [isCompactLayout, setViewMode]);

  // Rows of the Sessions list keep the function they were first given, so this one never changes.
  const openModelsRef = useRef<(open: { agentId: string } | { cronId: string }) => void>(() => {});
  useEffect(() => {
    openModelsRef.current = (open) => {
      setModelsRequest({ ...open, nonce: nextOpenRequestNonce() });
      chooseViewMode('models');
    };
  }, [chooseViewMode]);
  const openAgentModels = useCallback((agentId: string) => openModelsRef.current({ agentId }), []);
  const openCronModels = useCallback((cronId: string) => openModelsRef.current({ cronId }), []);

  const handleAttentionOpen = useCallback((target: OpenTarget) => {
    switch (target.type) {
      case 'task':
        if (!kanbanVisible) return;
        openTaskInBoard(target.id);
        break;
      case 'proposal':
        if (!kanbanVisible) return;
        setPendingProposalId(target.id);
        setViewMode('kanban');
        break;
      case 'cron':
        openCronsTab(target.id);
        break;
      case 'session':
        // The switch can wait on the unsaved-workspace dialog; leave the brief only once it is confirmed
        void switchSession(target.key).then((switched) => {
          if (!switched) return;
          setViewMode('chat');
          setCameFromAttention(true);
          // The chips are the only on-screen way back now, so a hidden top bar must show again
          setIsMobileTopBarHidden(false);
        });
        return;
      case 'source':
        if (target.source === 'tasks') {
          if (!kanbanVisible) return;
          setViewMode('kanban');
        } else {
          openCronsTab();
        }
        break;
    }
    setCameFromAttention(true);
    setIsMobileTopBarHidden(false);
  }, [kanbanVisible, openCronsTab, openTaskInBoard, setViewMode, switchSession]);

  // Apply an entry link once its target exists. A session link waits for the first
  // session list the gateway answers (that read also picks the default room); a task or
  // proposal opens the board exactly as the Attention view would. Query entries were
  // removed from the URL by takeAppDeepLink, so a reload cannot replay the jump.
  useEffect(() => {
    if (!deepLink) return;

    if (deepLink.taskId) {
      // An entry link names the target; it opens Tasks even when the Tasks chip is
      // hidden, then the board fetches and selects the task.
      openTaskInBoard(deepLink.taskId, { force: true });
      setDeepLink(null);
      return;
    }

    if (deepLink.proposalId) {
      // Same as a task link: the inbox is the target, not a suggestion to ask the
      // operator to enable Tasks first.
      setPendingProposalId(deepLink.proposalId);
      setViewMode('kanban', { force: true });
      setDeepLink(null);
      return;
    }

    if (deepLink.sessionKey) {
      // Wait for an authoritative list: a refresh the gateway did not answer ends the
      // loading state with an empty list, which must not drop the link.
      if (!sessionsReady) return;
      const sessionKey = deepLink.sessionKey;
      const exists = sessions.some((session) => getSessionKey(session) === sessionKey);
      if (exists) {
        void switchSession(sessionKey).then((switched) => {
          if (!switched) return;
          setViewMode('chat');
        });
      } else if (deepLink.view) {
        chooseViewMode(deepLink.view, { force: deepLink.view === 'kanban' });
      }
    }
    setDeepLink(null);
  }, [
    chooseViewMode,
    deepLink,
    openTaskInBoard,
    sessions,
    sessionsReady,
    setViewMode,
    switchSession,
  ]);

  // display: none drops an element's scroll offset in some browsers, so the brief's scroll is
  // remembered here and put back each time the view shows again
  const attentionScrollRef = useRef(0);
  const attentionWrapRef = useRef<HTMLDivElement>(null);
  const handleAttentionScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const scroller = event.target;
    // A hidden scroller has no height; whatever it reports then is not the operator's place
    if (!(scroller instanceof HTMLElement) || !scroller.classList.contains('attention-board') || scroller.clientHeight === 0) return;
    attentionScrollRef.current = scroller.scrollTop;
  }, []);
  useLayoutEffect(() => {
    if (viewMode !== 'attention') return;
    // The board scrolls inside its room plate.
    const scroller = attentionWrapRef.current?.querySelector('.attention-board');
    if (scroller instanceof HTMLElement && attentionScrollRef.current > 0) {
      scroller.scrollTop = attentionScrollRef.current;
    }
  }, [viewMode]);

  const sessionCommands = useMemo(
    () => createSessionCommands(sessions, currentSession, agentName, handleSessionChange),
    [sessions, currentSession, agentName, handleSessionChange],
  );

  // Cmd+Up and Cmd+Down open the main agent above or below in the Agents panel, in its order
  // (pins first). Chat view only: Desk and Tasks hide the chat the switch would show.
  const { pinnedKeys } = usePinnedSessions();
  const adjacentAgent = useCallback(
    (direction: 1 | -1) => getAdjacentAgentSessionKey(sessions, currentSession, direction, pinnedKeys),
    [sessions, currentSession, pinnedKeys],
  );
  const openAdjacentAgent = useCallback((direction: 1 | -1) => {
    const key = adjacentAgent(direction);
    if (key) handleSessionChange(key);
  }, [adjacentAgent, handleSessionChange]);
  const openPreviousAgent = useCallback(() => openAdjacentAgent(-1), [openAdjacentAgent]);
  const openNextAgent = useCallback(() => openAdjacentAgent(1), [openAdjacentAgent]);

  const [hiddenRows] = useHiddenRows();
  const nextUnread = useMemo(() => {
    if (!night || !Object.keys(unreadSessions ?? {}).length) return;
    const tree = buildAgentSidebarTree(sessions, { pinnedKeys });
    const rows = flattenAllTreeNodes(pruneHiddenRows(tree, hiddenRows, currentSession).visible);
    const at = rows.findIndex(row => row.key === currentSession);
    for (let step = 1; step <= rows.length; step++) {
      const key = rows[(at + step) % rows.length].key;
      if (key !== currentSession && unreadSessions[key]) return key;
    }
  }, [night, sessions, pinnedKeys, unreadSessions, currentSession, hiddenRows]);
  const nightSessions = night ? { night, nextUnread, onMarkRead: markSessionRead, replyMarkers } : {};

  // Global keyboard shortcuts
  useKeyboardShortcuts([
    ...(nextUnread && viewMode === 'chat' ? [{
      key: 'ArrowDown', alt: true, skipInEditor: true,
      when: (event: KeyboardEvent) => !isModalDialogOpen() && agentSwitchKeyApplies(event),
      handler: () => handleSessionChange(nextUnread),
    }] : []),
    { key: 'k', meta: true, when: () => !isModalDialogOpen(), handler: handleOpenPalette },
    ...(viewMode === 'chat' ? [{ key: 'b', meta: true, when: () => !isModalDialogOpen(), handler: handleToggleFileBrowser }] : []),
    // A thought can come anywhere, so Cmd+J also works over an open drawer or dialog.
    { key: 'j', meta: true, when: (event) => !event.repeat, handler: handleToggleCapture },
    // Cmd+F opens chat search (yields to CodeMirror search in editor). Attention and Tasks hide the chat, so there the browser's own find keeps the key.
    ...(viewMode === 'chat' ? [{ key: 'f', meta: true, when: () => !isModalDialogOpen(), handler: toggleSearch, skipInEditor: true }] : []),
    { key: 'c', ctrl: true, handler: handleCtrlC, preventDefault: false },
    // While a voice call is open, a call is ringing or the missed-calls panel
    // is open, Escape belongs to that surface. Escape otherwise waits for the
    // page: a dialog, drawer, menu or field that closes on it marks the key
    // used and the shortcut stands down. These surfaces do not mark it, so
    // leaving the key registered would also abort a reply behind them. The
    // browser closes its own dialogs only when no one took the key, so while
    // any dialog holds the page the shortcut does not take it either.
    ...(voiceCallTarget || incomingRinging || missedPanelOpen ? [] : [{ key: 'Escape', when: () => !isModalDialogOpen(), handler: handleEscape, skipInEditor: true, yieldToSurfaces: true }]),
    // Cmd+Up/Down → previous/next main agent. With no other agent to open, the key moves the caret as usual.
    ...(viewMode === 'chat' ? [
      { key: 'ArrowUp', meta: true, when: (e: KeyboardEvent) => agentSwitchKeyApplies(e) && adjacentAgent(-1) !== null, handler: openPreviousAgent },
      { key: 'ArrowDown', meta: true, when: (e: KeyboardEvent) => agentSwitchKeyApplies(e) && adjacentAgent(1) !== null, handler: openNextAgent },
    ] : []),
  ]);
  // The palette offers them where the keys work: in Chat, with another agent to open.
  const offerAgentSwitch = useMemo(() => viewMode === 'chat' && adjacentAgent(1) !== null, [viewMode, adjacentAgent]);
  const agentSwitchCommands = useMemo(
    () => (offerAgentSwitch ? createAgentSwitchCommands(openPreviousAgent, openNextAgent) : []),
    [offerAgentSwitch, openPreviousAgent, openNextAgent],
  );

  const modelCommands = useMemo(() => {
    if (!canShowModels) return [];
    const agents = sessions.flatMap((session) => {
      const key = getSessionKey(session);
      const id = isTopLevelAgentSessionKey(key) ? getRootAgentId(key) : null;
      return id ? [{ id, name: getAgentDisplayName(session, id, agentName) }] : [];
    });
    return createModelCommands(agents, openAgentModels);
  }, [agentName, canShowModels, openAgentModels, sessions]);

  const commands = useMemo(
    () => [...staticCommands, ...scratchpad.commands, ...agentSwitchCommands, ...modelCommands, ...sessionCommands],
    [staticCommands, scratchpad.commands, agentSwitchCommands, modelCommands, sessionCommands],
  );

  const workspaceSearch = useMemo<WorkspaceSearch | undefined>(() => {
    if (!night || !paletteOpen) return;
    const visible = pruneHiddenRows(buildAgentSidebarTree(sessions), hiddenRows, currentSession).visible;
    const visibleRooms = new Set(flattenAllTreeNodes(visible).map(row => row.key));
    return {
      agent: workspaceAgentId,
      room: currentSession,
      visibleRooms,
      messages: visibleRooms.has(currentSession) ? [...searchRowsAbove, ...chatMessages] : [],
      memories,
      memoriesFailed,
      memoriesLoading,
      loadMemories: isCompactLayout && !chatMounted && !topBarDashboardNeeded ? refreshMemories : undefined,
      history: historyLoaded && visibleRooms.has(currentSession) ? {
        more: Boolean(olderHistory.canRead), state: olderHistory.state, read: readOlderHistory,
      } : undefined,
      tree: treeCache,
      openPaths: openFiles.map(file => file.path),
      showTasks: kanbanVisible,
      onMessage: (message, query) => {
        openSearch();
        setSearchTarget({ query, message, room: currentSession, nonce: nextOpenRequestNonce() });
      },
      onMemory: item => {
        chooseViewMode('chat');
        const nonce = nextOpenRequestNonce();
        setWorkspaceFocusRequest({ tab: 'memory', memory: { agent: workspaceAgentId, item }, nonce });
        if (isCompactLayout) {
          setIsMobileTopBarHidden(false);
          setTopBarPanelRequest({ panel: 'workspace', nonce });
        }
      },
      onPath: path => {
        chooseViewMode('chat');
        void openFile(path);
      },
      onTask: openTaskInBoard,
    };
  }, [night, paletteOpen, sessions, hiddenRows, currentSession, workspaceAgentId, chatMessages, searchRowsAbove,
    memories, memoriesFailed, memoriesLoading, refreshMemories, chatMounted, topBarDashboardNeeded,
    historyLoaded, olderHistory, readOlderHistory, treeCache, openFiles, kanbanVisible, openSearch,
    chooseViewMode, isCompactLayout, openFile, openTaskInBoard]);

  const handleSpawnSession = useCallback((opts: SpawnSessionOpts) => {
    const targetSessionKey = opts.kind === 'root'
      ? buildAgentRootSessionKey(opts.agentName?.trim() || 'agent', sessions.map(getSessionKey))
      : opts.parentSessionKey?.trim() || getWorkspaceRootSessionKey(currentSession) || currentSession;
    const targetLabel = opts.kind === 'root'
      ? opts.agentName?.trim() || 'New agent'
      : getWorkspaceSwitchLabel(targetSessionKey);

    return requestWorkspaceTransition(targetSessionKey, targetLabel, async () => {
      await spawnSession(opts);
    });
  }, [currentSession, getWorkspaceSwitchLabel, requestWorkspaceTransition, sessions, spawnSession]);

  // Removing the agent whose workspace is open moves Nerve to another agent, so unsaved edits get
  // the same Save, Discard or Cancel prompt as a switch. Cancel removes nothing.
  const handleRemoveAgent = useCallback(async (agentId: string, opts: RemoveAgentOpts) => {
    if (getWorkspaceAgentId(currentSession) !== agentId) {
      await removeAgent(agentId, opts);
      return;
    }
    const remaining = sessions.filter((session) => getRootAgentId(getSessionKey(session)) !== agentId);
    // Empty when no other agent has a session on screen, though the gateway may still have one.
    const nextSessionKey = pickDefaultSessionKey(remaining);
    const nextLabel = nextSessionKey ? getWorkspaceSwitchLabel(nextSessionKey) : 'another agent';
    const proceeded = await requestWorkspaceTransition(nextSessionKey, nextLabel, async () => {
      await removeAgent(agentId, opts);
    }, { removingAgentId: agentId });
    if (!proceeded) throw new Error('Nothing was removed: the unsaved workspace edits are still open.');
  }, [currentSession, getWorkspaceSwitchLabel, removeAgent, requestWorkspaceTransition, sessions]);

  // Boot sequence: fade in panels when connected
  useEffect(() => {
    if (connectionState === 'connected' && !booted) {
      const timer = setTimeout(() => setBooted(true), 50);
      return () => clearTimeout(timer);
    }
  }, [connectionState, booted]);

  const handleCompactLayoutChange = useCallback((nextIsCompactLayout: boolean) => {
    setIsCompactLayout(nextIsCompactLayout);
    if (!nextIsCompactLayout) {
      setIsMobileTopBarHidden(false);
    }
    setFileBrowserCollapsedState(prevCollapsed => {
      if (nextIsCompactLayout) {
        persistDesktopFileBrowserCollapsed(prevCollapsed);
        return true;
      }

      return desktopFileBrowserCollapsed;
    });
  }, [desktopFileBrowserCollapsed, persistDesktopFileBrowserCollapsed]);

  // Responsive mode: switch to chat-first layout on smaller screens
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mq = window.matchMedia('(max-width: 900px)');
    const onChange = (event: MediaQueryListEvent) => {
      handleCompactLayoutChange(event.matches);
    };

    if (mq.addEventListener) {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }

    // Safari fallback
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, [handleCompactLayoutChange]);

  // Handlers for TTS provider/model changes
  const handleTtsProviderChange = useCallback((provider: TTSProvider) => {
    setTtsProvider(provider);
  }, [setTtsProvider]);

  const handleTtsModelChange = useCallback((model: string) => {
    setTtsModel(model);
  }, [setTtsModel]);

  const handleSttProviderChange = useCallback((provider: 'local' | 'openai') => {
    setSttProvider(provider);
  }, [setSttProvider]);

  const handleSttInputModeChange = useCallback((mode: STTInputMode) => {
    setSttInputMode(mode);
  }, [setSttInputMode]);

  const handleSttModelChange = useCallback((model: string) => {
    setSttModel(model);
  }, [setSttModel]);

  const chatContent = chatMounted ? (
    <OpenCanvas.Provider value={canvas.open}>
    <TabbedContentArea
      night={night}
      onRevealFolder={revealFolder}
      linkNotice={linkNotice?.agentId === workspaceAgentId ? linkNotice : null}
      onCancelLink={cancelLink}
      activeTab={activeTab}
      openFiles={openFiles}
      openBeads={visibleOpenBeads}
      workspaceAgentId={workspaceAgentId}
      onSelectTab={setActiveTab}
      onCloseTab={closeWorkspaceTab}
      onContentChange={updateContent}
      onSaveFile={handleSaveFile}
      onReloadFile={reloadFile}
      onOverwriteFile={handleOverwriteFile}
      onDismissDiskChange={dismissDiskChange}
      onRetryFile={reloadFile}
      onOpenWorkspacePath={openWorkspacePath}
      onOpenBeadId={openBeadId}
      pathLinkPrefixes={chatPathLinkPrefixes}
      pathLinkAliases={chatPathLinkAliases}
      visible={viewMode === 'chat'}
      chatPanel={
        <PanelErrorBoundary name="Chat">
          <LiveChatPanel
            ref={attachChatPanelRef}
            id="main-chat"
            messages={chatMessages}
            onSend={handleSend}
            question={composerQuestion}
            onAbort={handleAbort}
            intervention={intervention}
            failedTurn={failedTurn}
            isGenerating={isGenerating}
            runStartedAt={runStartedAt}
            onWakeWordState={handleWakeWordState}
            onReset={handleReset}
            searchOpen={searchOpen}
            searchTarget={searchTarget}
            onSearchClose={closeSearch}
            agentName={chatRoomNames.agentName}
            sessionName={chatRoomNames.sessionName}
            agentHue={currentAgentHue}
            describeParty={describeParty}
            onOpenSession={openAgentChat}
            loadMore={loadMore}
            olderHistory={olderHistory}
            onRetryOlder={retryOlderHistory}
            rowsAbove={searchRowsAbove}
            onReadOlder={readOlderHistory}
            onShowRowsFrom={showRowsFrom}
            onShowFullMessage={showFullMessage}
            onDismissReloaded={dismissReloadedHistory}
            hasMore={hasMore}
            historyLoaded={historyLoaded}
            roomKey={currentSession}
            night={night}
            replyMarker={night ? replyMarkers?.get(currentSession) : undefined}
            onReadReply={night ? markSessionRead : undefined}
            performanceMode={performanceMode}
            onToggleFileBrowser={isCompactLayout ? handleToggleFileBrowser : fileBrowserCollapsed ? handleToggleFileBrowser : undefined}
            isFileBrowserCollapsed={fileBrowserCollapsed}
            onToggleMobileTopBar={isCompactLayout ? toggleMobileTopBar : undefined}
            isMobileTopBarHidden={isMobileTopBarHidden}
            onOpenWorkspacePath={openWorkspacePath}
            pathLinkPrefixes={chatPathLinkPrefixes}
            pathLinkAliases={chatPathLinkAliases}
            onOpenBeadId={openBeadId}
            showCommandPaletteButton={commandPaletteButtonVisible && !paletteOpen && !settingsOpen && viewMode === 'chat'}
            onOpenCommandPalette={handleOpenPalette}
            backEnabled={viewMode === 'chat'}
            onCall={currentRootAgentId ? handleCallAgent : undefined}
            progressCard={
              <ChatProgress
                active={viewMode === 'chat' && activeTab === 'chat' && pendingQuestions.length === 0}
                session={sessionsStale ? undefined : currentSessionData}
                agentId={currentRootAgentId}
                runStartedAt={runStartedAt}
                compact={isCompactLayout}
                running={isGenerating || (!!currentSessionData && isSessionLive(currentSessionData, busyState, agentStatus))}
              />
            }
            questionDock={questions && pendingQuestions.length > 0 ? (
              <Suspense fallback={null}>
              <QuestionDock
                prompts={pendingQuestions}
                selectedId={activeQuestion?.id}
                onSelectRequest={(id) => setSelectedQuestion({ room: currentSession, id })}
                drafts={questions.state.drafts}
                steps={questions.state.steps}
                submitting={questions.state.submitting}
                errors={questions.state.errors}
                notices={questions.state.notices}
                onToggleOption={questions.toggleOption}
                onFreeText={questions.setFreeText}
                onStep={questions.setStep}
                onSubmit={questions.submit}
                onSkip={questions.skip}
                onDismissNotice={questions.dismissNotice}
                agentName={chatRoomNames.agentName}
                agentHue={currentAgentHue}
                disabled={connectionState !== 'connected'}
              />
              </Suspense>
            ) : undefined}
          />
        </PanelErrorBoundary>
      }
    />
    </OpenCanvas.Provider>
  ) : null;

  const renderRightPanels = (onSelect: (key: string) => Promise<void> | void) => (
    <div className="nerve-right-stack flex-1 flex flex-col min-h-0 bg-background">
      <div className="nerve-right-pane flex-1 flex flex-col min-h-0 overflow-hidden border-b border-border">
        <PanelErrorBoundary name="Sessions">
          <Suspense fallback={<LoadingStatus label="Loading sessions" />}>
            <SessionList
              {...nightSessions}
              sessions={sessions}
              currentSession={currentSession}
              busyState={busyState}
              awaitingSessions={awaitingSessions}
              agentStatus={agentStatus}
              streamedTokens={streamedTokens}
              unreadSessions={unreadSessions}
              onSelect={onSelect}
              onPrefetch={prefetchHistory}
              onRefresh={refreshSessions}
              onDelete={deleteSession}
              onRemoveAgent={handleRemoveAgent}
              getAgentRemovalInfo={getAgentRemovalInfo}
              onSpawn={handleSpawnSession}
              onRename={renameSession}
              onAbort={intervention?.canStop ? handleAbort : undefined}
              onOpenModels={canShowModels ? openAgentModels : undefined}
              isLoading={sessionsLoading}
              isStale={sessionsStale}
              agentName={agentName}
            />
          </Suspense>
        </PanelErrorBoundary>
      </div>
      <div className="nerve-right-pane flex-1 flex flex-col min-h-0 overflow-hidden">
        <PanelErrorBoundary name="Workspace">
          <Suspense fallback={<LoadingStatus label="Loading workspace" />}>
            <WorkspacePanel
              backgroundCronCount={viewMode === 'chat' ? backgroundCronCount : undefined}
              workspaceAgentId={workspaceAgentId}
              memories={memories}
              onRefreshMemories={refreshMemories}
              memoriesLoading={memoriesLoading}
              memoriesFailed={memoriesFailed}
              remoteWorkspace={remoteWorkspace}
              onOpenBoard={() => setViewMode('kanban')}
              onOpenTask={openTaskInBoard}
              onOpenCronModels={canShowModels ? openCronModels : undefined}
              focusRequest={workspaceFocusRequest}
              fileChanges={fileChanges}
            />
          </Suspense>
        </PanelErrorBoundary>
      </div>
    </div>
  );

  // What opens another room from a dropdown closes it, so the room is not left under it
  const compactSessionsPanel = (closePanel: () => void) => (
    <Suspense fallback={<LoadingStatus label="Loading sessions" />}>
      <PanelErrorBoundary name="Sessions">
        <SessionList
          {...nightSessions}
          sessions={sessions}
          currentSession={currentSession}
          busyState={busyState}
          awaitingSessions={awaitingSessions}
          agentStatus={agentStatus}
          streamedTokens={streamedTokens}
          unreadSessions={unreadSessions}
          onSelect={(key) => {
            closePanel();
            handleSessionChange(key);
          }}
          onPrefetch={prefetchHistory}
          onRefresh={refreshSessions}
          onDelete={deleteSession}
          onRemoveAgent={handleRemoveAgent}
          getAgentRemovalInfo={getAgentRemovalInfo}
          onSpawn={handleSpawnSession}
          onRename={renameSession}
          onAbort={intervention?.canStop ? handleAbort : undefined}
          onOpenModels={canShowModels ? (agentId) => {
            closePanel();
            openAgentModels(agentId);
          } : undefined}
          isLoading={sessionsLoading}
          isStale={sessionsStale}
          agentName={agentName}
          compact
        />
      </PanelErrorBoundary>
    </Suspense>
  );

  const compactWorkspacePanel = (closePanel: () => void) => (
    <Suspense fallback={<LoadingStatus label="Loading workspace" />}>
      <PanelErrorBoundary name="Workspace">
        <WorkspacePanel
          backgroundCronCount={viewMode === 'chat' ? backgroundCronCount : undefined}
          workspaceAgentId={workspaceAgentId}
          memories={memories}
          onRefreshMemories={refreshMemories}
          memoriesLoading={memoriesLoading}
          memoriesFailed={memoriesFailed}
          remoteWorkspace={remoteWorkspace}
          compact
          onOpenBoard={() => setViewMode('kanban')}
          onOpenTask={openTaskInBoard}
          onOpenCronModels={canShowModels ? (cronId) => {
            closePanel();
            openCronModels(cronId);
          } : undefined}
          focusRequest={workspaceFocusRequest}
          fileChanges={fileChanges}
        />
      </PanelErrorBoundary>
    </Suspense>
  );

  // Attention, Tasks and Models take the whole main area: no file column, chat or side panels
  const fullAreaView = viewMode !== 'chat';
  const showTopBar = !isCompactLayout || !isMobileTopBarHidden || fullAreaView;
  const showCompactFileBrowser = isCompactLayout && !fullAreaView && !fileBrowserCollapsed;

  useLayoutEffect(() => {
    if (!showTopBar) {
      setTopBarHeight(null);
      return;
    }
    const el = topBarContainerRef.current;
    if (!el) return;
    const measure = () => {
      const nextHeight = el.getBoundingClientRect().height;
      setTopBarHeight(nextHeight > 0 ? Math.ceil(nextHeight) : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showTopBar]);

  const bannerTopClass = showTopBar
    ? 'top-[calc(env(safe-area-inset-top,0px)+var(--topbar-height,2.933rem)+0.25rem)] max-[639px]:top-[calc(env(safe-area-inset-top,0px)+var(--topbar-height,5.933rem)+0.25rem)]'
    : 'top-[calc(env(safe-area-inset-top,0px)+0.5rem)]';
  const mobileDrawerTopClass = showTopBar
    ? 'pt-[calc(env(safe-area-inset-top,0px)+var(--topbar-height,2.933rem))] max-[639px]:pt-[calc(env(safe-area-inset-top,0px)+var(--topbar-height,5.933rem))]'
    : 'pt-safe';
  const shellStyle = topBarHeight !== null
    ? ({ '--topbar-height': `${topBarHeight}px` } as CSSProperties)
    : undefined;
  const handleOpenCompactFileBrowserFromSwipe = useCallback(() => {
    setFileBrowserCollapsed(false);
  }, [setFileBrowserCollapsed]);
  const compactFileBrowserSwipeEnabled =
    isCompactLayout &&
    !fullAreaView &&
    fileBrowserCollapsed &&
    !paletteOpen;
  const compactFileBrowserSwipe = useEdgeSwipeToOpen({
    enabled: compactFileBrowserSwipeEnabled,
    onOpen: handleOpenCompactFileBrowserFromSwipe,
  });

  // The form shows only while it has something to ask: the connect failed, or there is nothing to connect to by itself.
  const connectDialogOpen = dialogOpen && connectionState !== 'connected' && connectionState !== 'reconnecting';

  return (
    <div
      className="nerve-shell relative h-dvh flex flex-col overflow-hidden bg-background"
      style={shellStyle}
      data-booted={booted}
      data-testid="app-shell"
      onPointerDownCapture={compactFileBrowserSwipe.bind.onPointerDown}
      onPointerMoveCapture={compactFileBrowserSwipe.bind.onPointerMove}
      onPointerUpCapture={compactFileBrowserSwipe.bind.onPointerUp}
      onPointerCancelCapture={compactFileBrowserSwipe.bind.onPointerCancel}
    >
      {/* Skip to main content link for keyboard navigation */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-[100] focus:rounded-[3px] focus:border focus:border-border focus:bg-popover focus:px-3 focus:py-1.5 focus:text-[0.867rem] focus:font-semibold focus:text-foreground"
      >
        Skip to main content
      </a>
      {/* Service worker update: prompt, never an automatic reload (docs/PWA.md). */}
      <UpdateNotice />
      <PushSubscriptionSync />
      {connectDialogOpen && (
        <ConnectDialog
          open={connectDialogOpen}
          onConnect={handleConnect}
          error={connectError}
          defaultUrl={editableUrl}
          defaultToken={editableToken}
          officialUrl={officialUrl}
          serverSideAuth={serverSideAuth}
          onEdit={cancelAutoConnect}
        />
      )}

      {/* Until the first connect lands or the form opens, the boot mark covers the shell, as the loading screen before it does. */}
      {!booted && !connectDialogOpen && (
        <div className="absolute inset-0 z-50">
          <BootMark />
        </div>
      )}

      {/*
       * Connectivity banners. The browser's offline state is the plainest truth: no
       * request can leave, so say that instead of blaming the gateway. The gateway's
       * own reconnecting banner takes over as soon as the browser is online again.
       */}
      {!isOnline && (!booted || viewMode !== 'attention') && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed left-1/2 ${bannerTopClass} z-50 flex max-w-[calc(100vw-1.067rem)] -translate-x-1/2 items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground nerve-menu-shadow`}
        >
          <Pane state="error" />
          <span className="min-w-0 text-left leading-5">
            Offline. The gateway is unreachable and messages will not send.
          </span>
        </div>
      )}

      {isOnline && connectionState === 'reconnecting' && !gatewayRestarting && !gatewayRestartNotice && (
        <div className={`fixed left-1/2 ${bannerTopClass} z-50 flex max-w-[calc(100vw-1.067rem)] -translate-x-1/2 items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground nerve-menu-shadow`}>
          <Pane state="error" />
          <span className="min-w-0 text-left leading-5">
            Signal lost. Reconnecting{reconnectAttempt > 1 ? `, attempt ${reconnectAttempt}` : ''}.
          </span>
        </div>
      )}

      {isOnline && gatewayRestarting && (
        <div className={`fixed left-1/2 ${bannerTopClass} z-50 flex max-w-[calc(100vw-1.067rem)] -translate-x-1/2 items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground nerve-menu-shadow`}>
          <Pane state="live" />
          <span className="min-w-0 text-left leading-5">Gateway restarting…</span>
        </div>
      )}

      {isOnline && !gatewayRestarting && gatewayRestartNotice && (
        <button
          type="button"
          onClick={dismissNotice}
          className={`fixed left-1/2 ${bannerTopClass} z-50 flex max-w-[calc(100vw-1.067rem)] -translate-x-1/2 cursor-pointer items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground nerve-menu-shadow transition-colors duration-[120ms] hover:bg-raised`}
        >
          <Pane state={gatewayRestartNotice.ok ? 'off' : 'error'} />
          <span className="min-w-0 text-left leading-5">{gatewayRestartNotice.message}</span>
        </button>
      )}
      
      {/* The compact bar can be hidden from chat only; the full-area views always keep it, as it holds the view chips */}
      {showTopBar && (
        <div ref={topBarContainerRef} className="shrink-0">
          <TopBar
            onSettings={openSettings}
            tokenData={tokenData}
            tokenRange={tokenRange}
            onTokenRangeChange={setTokenRange}
            mobilePanelButtonsVisible={isCompactLayout}
            sessionsPanel={compactSessionsPanel}
            workspacePanel={compactWorkspacePanel}
            viewMode={viewMode}
            onViewModeChange={chooseViewMode}
            showKanbanView={kanbanVisible}
            showModelsView={canShowModels}
            unsavedModels={unsavedModels}
            performanceMode={performanceMode}
            activity={shellActivity}
            fleet={shellFleet}
            phoneAction={scratchpad.phone && <ScratchpadButton scratchpad={scratchpad} />}
            extraActions={
              <>
                {!scratchpad.phone && <ScratchpadButton scratchpad={scratchpad} />}
                <MissedCallsButton
                  missed={incomingCalls.missed}
                  unseenMissed={incomingCalls.unseenMissed}
                  describeAgent={describeMissedCaller}
                  onOpen={() => { void incomingCalls.markMissedSeen(); }}
                  onCallBack={handleCallBack}
                  onDismiss={(id) => { void incomingCalls.dismissMissed(id); }}
                  onOpenChange={setMissedPanelOpen}
                />
              </>
            }
            openPanelRequest={topBarPanelRequest}
            onPanelChange={handleTopBarPanelChange}
          />
        </div>
      )}

      {settingsOpen && (
        <PanelErrorBoundary name="Settings">
          <Suspense fallback={null}>
            <SettingsDrawer
              night={night}
              open={settingsOpen}
              onClose={closeSettings}
              focus={settingsFocus}
              gatewayUrl={editableUrl}
              gatewayToken={editableToken}
              onUrlChange={setEditableUrl}
              onTokenChange={setEditableToken}
              onReconnect={handleReconnect}
              connectionState={connectionState}
              soundEnabled={soundEnabled}
              onToggleSound={toggleSound}
              uiSoundVolume={uiSoundVolume}
              onUiSoundVolumeChange={setUiSoundVolume}
              ttsProvider={ttsProvider}
              ttsModel={ttsModel}
              onTtsProviderChange={handleTtsProviderChange}
              onTtsModelChange={handleTtsModelChange}
              sttProvider={sttProvider}
              sttInputMode={sttInputMode}
              sttModel={sttModel}
              onSttProviderChange={handleSttProviderChange}
              onSttInputModeChange={handleSttInputModeChange}
              onSttModelChange={handleSttModelChange}
              wakeWordEnabled={wakeWordEnabled}
              onToggleWakeWord={handleToggleWakeWord}
              liveTranscriptionPreview={liveTranscriptionPreview}
              onToggleLiveTranscriptionPreview={toggleLiveTranscriptionPreview}
              agentName={agentName}
              onLogout={onLogout}
              onGatewayRestart={handleGatewayRestart}
              gatewayRestarting={gatewayRestarting}
            />
          </Suspense>
        </PanelErrorBoundary>
      )}
      
      {/* Only for a run's chat: the view chips do not lead back to its task. They do lead back to the Desk. */}
      {returningFromRun && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 text-[0.867rem]">
          <button type="button" className="shell-chip max-sm:min-h-11" onClick={backToTask}>← Back to task</button>
        </div>
      )}
      <main id="main-content" tabIndex={-1} className="nerve-shell-main flex-1 flex overflow-hidden min-h-0 outline-none">
        {/* File tree: desktop inline, mobile drawer */}
        {workspaceAgentId && !isCompactLayout && chatMounted && (
          <div className={`nerve-col-left ${fullAreaView ? 'hidden' : fileBrowserCollapsed ? 'contents' : 'h-full min-h-0 bg-background'}`}>
            <PanelErrorBoundary name="File Explorer">
              <Suspense fallback={fileBrowserCollapsed ? null : <LoadingStatus label="Loading files" />}>
              <FileTreePanel
                treeCache={treeCache}
                workspaceAgentId={workspaceAgentId}
                onOpenFile={openFile}
                onUserSelect={cancelLink}
                onAddToChat={handleAddToChat}
                addToChatEnabled={addToChatEnabled}
                fileChanges={fileChanges}
                resyncRequest={fileTreeResyncRequest}
                revealRequest={revealRequest}
                onRevealHandled={dropRevealRequest}
                onRemapOpenPaths={remapOpenPaths}
                onPathChangeStart={ignorePathChange}
                onCloseOpenPaths={closeOpenPathsByPrefix}
                isCompactLayout={false}
                collapsed={fileBrowserCollapsed}
                onCollapseChange={setFileBrowserCollapsed}
                agentRunning={workspaceAgentRunning}
              />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        )}

        {workspaceAgentId && showCompactFileBrowser && chatMounted && (
          <>
            <button
              type="button"
              className="fixed inset-0 z-30 hidden bg-black/48 max-[900px]:block"
              onClick={() => setFileBrowserCollapsed(true)}
              aria-label="Close file explorer"
            />
            <div className={`nerve-mobile-drawer pointer-events-none fixed inset-0 z-40 hidden pb-[calc(var(--row-unit)+env(safe-area-inset-bottom,0px))] max-[900px]:flex ${mobileDrawerTopClass}`}>
              <div className="pointer-events-auto h-full w-[min(86vw,320px)] max-w-full border-r border-border bg-card pl-safe nerve-menu-shadow animate-in slide-in-from-left-4 duration-200">
                <PanelErrorBoundary name="File Explorer">
                  <Suspense fallback={<LoadingStatus label="Loading files" />}>
                  <FileTreePanel
                    treeCache={treeCache}
                    workspaceAgentId={workspaceAgentId}
                    onOpenFile={openFile}
                    onUserSelect={cancelLink}
                    onAddToChat={handleAddToChat}
                    addToChatEnabled={addToChatEnabled}
                    fileChanges={fileChanges}
                    resyncRequest={fileTreeResyncRequest}
                    revealRequest={revealRequest}
                    onRevealHandled={dropRevealRequest}
                    onRemapOpenPaths={remapOpenPaths}
                    onPathChangeStart={ignorePathChange}
                    onCloseOpenPaths={closeOpenPathsByPrefix}
                    isCompactLayout={true}
                    collapsed={false}
                    onCollapseChange={setFileBrowserCollapsed}
                agentRunning={workspaceAgentRunning}
                  />
                  </Suspense>
                </PanelErrorBoundary>
              </div>
            </div>
          </>
        )}

        {/*
         * Chat panel is always rendered but hidden when kanban is active.
         * This keeps ChatPanel → InputBar → useVoiceInput mounted so that
         * in-progress voice recording / STT transcription survives tab switches.
         * See: https://github.com/.../issues/64
         */}
        {/* Wait to import the background reader, too. Its dependencies compete with the opening chat. */}
        {viewMode !== 'attention' && !openingChat && (
          <SilentBoundary name="BoardFleetReader">
            <Suspense fallback={null}>
              <BoardFleetReader active kanbanEnabled={kanbanVisible} onCronCount={setBackgroundCronCount} />
            </Suspense>
          </SilentBoundary>
        )}
        {/* Attention stays mounted after its first showing and is only hidden while another view is open */}
        {attentionMounted && (
          <div
            ref={attentionWrapRef}
            onScrollCapture={handleAttentionScroll}
            className={`nerve-col-center boot-panel flex-1 min-w-0 min-h-0 overflow-hidden bg-background${viewMode === 'attention' ? '' : ' hidden'}`}
          >
            <PanelErrorBoundary name="Desk">
              <Suspense fallback={<LoadingStatus label="Loading Desk" fill />}>
                <AttentionView
                  active={viewMode === 'attention'}
                  night={night}
                  compact={isCompactLayout}
                  kanbanEnabled={kanbanVisible}
                  onOpen={handleAttentionOpen}
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        )}
        {viewMode === 'kanban' && (
          <div className="nerve-col-center boot-panel flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden bg-background">
            <PanelErrorBoundary name="Tasks">
              <Suspense fallback={<LoadingStatus label="Loading tasks" fill />}>
                <KanbanPanel
                  initialTaskId={pendingTaskId}
                  night={night}
                  initialFilters={night ? taskVisit?.filters : undefined}
                  onOpenRun={night ? openTaskRun : undefined}
                  onInitialTaskConsumed={() => setPendingTaskId(null)}
                  initialProposalId={pendingProposalId}
                  onInitialProposalConsumed={() => setPendingProposalId(null)}
                  createTaskRequest={pendingCreateTask}
                  onCreateTaskRequestConsumed={() => setPendingCreateTask(null)}
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        )}
        {/* Models stays mounted after its first showing, also while Settings hides it: it holds changes nobody saved yet */}
        {modelsMounted && !modelsAbsent && (
          <div className={`nerve-col-center boot-panel flex-1 min-w-0 min-h-0 overflow-hidden bg-background${showsModels ? '' : ' hidden'}`}>
            <PanelErrorBoundary name="Models">
              <Suspense fallback={<LoadingStatus label="Loading models" fill />}>
                <ModelsView
                  active={showsModels}
                  request={modelsRequest}
                  onOpenChat={handleSessionChange}
                  onOpenCron={openCronsTab}
                  onUnsaved={setUnsavedModels}
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        )}
        <ChatProgressProvider>
          {chatMounted && (isCompactLayout ? (
            <div className={`nerve-col-center flex-1 min-w-0 min-h-0 overflow-hidden bg-background boot-panel${fullAreaView ? ' hidden' : ''}`}>
              <Suspense fallback={<LoadingStatus label="Loading messages" fill />}>{chatContent}</Suspense>
              {preview}
            </div>
          ) : (
            <div style={{ display: fullAreaView ? 'none' : 'contents' }}>
              <ResizablePanels
                leftPercent={preview ? canvas.ratio : panelRatio}
                onResize={preview ? canvas.setRatio : setPanelRatio}
                minLeftPercent={30}
                maxLeftPercent={85}
                rightWidthPx={!preview && fileBrowserCollapsed ? desktopRightPanelWidth : null}
                onRightWidthChange={preview || fileBrowserCollapsed ? undefined : setDesktopRightPanelWidth}
                leftClassName="nerve-col-center boot-panel overflow-hidden bg-background"
                rightClassName="nerve-col-right boot-panel flex flex-col bg-background"
                left={<Suspense fallback={<LoadingStatus label="Loading messages" fill />}>{chatContent}</Suspense>}
                right={(
                  <>
                    {preview}
                    <div className={preview ? 'hidden' : 'contents'}>{renderRightPanels(handleSessionChange)}</div>
                  </>
                )}
              />
            </div>
          ))}
        </ChatProgressProvider>
        <ScratchpadPad scratchpad={scratchpad} inChat={viewMode === 'chat'} />
      </main>

      {/* Status Bar. Not on a phone's Desk: its heading already gives the counts, and the room is
          short. The shell's own padding keeps the Desk clear of the home indicator. */}
      {!(isCompactLayout && viewMode === 'attention') && (
        <div data-testid="statusbar-slot" className="nerve-statusbar-slot boot-panel" style={{ transitionDelay: '200ms' }}>
          <StatusBar
            connectionState={connectionState}
            sessionCount={sessions.length}
            sessions={sessions}
            busyState={busyState}
            unreadSessions={unreadSessions}
            agentStatus={agentStatus}
            awaitingSessions={awaitingSessions}
            generating={isGenerating}
            currentSessionKey={currentSession}
            contextTokens={contextTokens}
            contextLimit={contextLimit}
            lastHeartbeatAt={lastHeartbeatAt}
            performanceMode={performanceMode}
            showResources={showSystemResources}
            onOpenResources={openHostSettings}
          />
        </div>
      )}

      <ScratchpadCapture scratchpad={scratchpad} agentName={agentName} />

      {/* Command Palette */}
      {(paletteOpen || paletteMounted) && (
        <PanelErrorBoundary name="Command Palette">
          <Suspense fallback={null}>
            <CommandPalette
              key={night ? currentSession : 'standard'}
              workspace={workspaceSearch}
              open={paletteOpen}
              onClose={closePalette}
              commands={commands}
            />
          </Suspense>
        </PanelErrorBoundary>
      )}

      {/* Reset Session Confirmation */}
      {showResetConfirm && (
        <Suspense fallback={null}>
        <ConfirmDialog
          open={showResetConfirm}
          title="Reset session"
          message="This will start fresh and clear all context."
          confirmLabel="Reset"
          cancelLabel="Cancel"
          onConfirm={confirmReset}
          onCancel={cancelReset}
          variant="danger"
        />
        </Suspense>
      )}

      {/* Gateway Restart Confirmation */}
      {showGatewayRestartConfirm && (
        <Suspense fallback={null}>
        <ConfirmDialog
          open={showGatewayRestartConfirm}
          title="Restart OpenClaw gateway"
          message="This will briefly interrupt gateway connectivity. Continue?"
          confirmLabel="Restart"
          cancelLabel="Cancel"
          onConfirm={confirmGatewayRestart}
          onCancel={cancelGatewayRestart}
          variant="warning"
        />
        </Suspense>
      )}

      {/* Close a file tab with unsaved edits */}
      {tabLimitDialog && <Suspense fallback={null}><ConfirmDialog {...tabLimitDialog} /></Suspense>}
      {pendingTabClose !== undefined && (
        <Suspense fallback={null}>
        <ConfirmDialog
          open={pendingTabClose !== undefined}
          title="Unsaved changes"
          message={tabClose?.phase === 'failed'
            ? `Could not save ${pendingTabClose?.name ?? 'this file'}. Try again, or discard its changes.`
            : `${pendingTabClose?.name ?? 'This file'} has unsaved changes. Save them before closing it?`}
          confirmLabel={tabCloseSaving ? 'Saving...' : 'Save'}
          alternateLabel="Discard"
          cancelLabel="Cancel"
          onConfirm={handleSaveTabClose}
          onAlternate={handleDiscardTabClose}
          onCancel={handleCancelTabClose}
          busy={tabCloseSaving}
        />
        </Suspense>
      )}

      {pendingWorkspaceSwitch !== null && (
        <Suspense fallback={null}>
          <WorkspaceSwitchDialog
            open={pendingWorkspaceSwitch !== null}
            targetLabel={pendingWorkspaceSwitch?.targetLabel || 'the other agent'}
            pendingAction={workspaceSwitchAction}
            error={workspaceSwitchError}
            onSaveAndSwitch={handleSaveAndSwitch}
            onDiscardAndSwitch={handleDiscardAndSwitch}
            onCancel={handleCancelWorkspaceSwitch}
          />
        </Suspense>
      )}

      {/* Spawn Agent Dialog (from command palette) */}
      {spawnDialogOpen && !spawnAbsent && (
        <Suspense fallback={null}>
          <SpawnAgentDialog
            open={spawnDialogOpen}
            onOpenChange={setSpawnDialogOpen}
            onSpawn={handleSpawnSession}
          />
        </Suspense>
      )}

      {incomingCall && incomingCaller && (
        <Suspense fallback={null}>
        <IncomingCallSheet
          key={incomingCall.request.id}
          view={incomingCall}
          agentName={incomingCaller.name}
          agentHue={incomingCaller.hue}
          onAnswer={() => { void incomingCalls.answer(incomingCall.request.id); }}
          onDecline={() => { void incomingCalls.decline(incomingCall.request.id); }}
        />
        </Suspense>
      )}

      {voiceCallTarget && (
        <Suspense fallback={null}>
          <VoiceCallOverlay
            key={`${voiceCallTarget.sessionKey}:${voiceCallTarget.callRequestId ?? 'dial'}`}
            target={voiceCallTarget}
            onClose={closeVoiceCall}
          />
        </Suspense>
      )}
    </div>
  );
}
