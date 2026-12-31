import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, forwardRef, useImperativeHandle, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetSidePanelState, useSidePanelState } from '@/features/workspace/sidePanelState';
import { clearComposerDrafts, composerDraftFor } from '@/features/chat/composerDrafts';
import { createTestServer, makeNote } from '@/test/scratchpad-server';
import App from './App';
import { demoTiming } from './features/canvas/catalog';
import { PreviewAction } from './features/canvas/PreviewAction';
import { useKeyboardShortcuts, type ShortcutConfig } from '@/hooks/useKeyboardShortcuts';
import { EMPTY_QUESTIONS_STATE, applyRequested, applyResolved, parseQuestionRecord } from '@/features/questions/questionModel';
import { lifestyleRecord } from '@/features/questions/testFixtures';
import { publishGatewayMethods } from '@/lib/gatewayMethods';
import { BackNavigationProvider } from '@/pwa/BackNavigationProvider';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import { createBackNavigator, type BackNavigationWindow } from '@/pwa/backNavigation';

type SaveResult = { ok: boolean; conflict?: boolean };
type SaveAllResult = { ok: boolean; failedPath?: string; conflict?: boolean };

const originalFetch = global.fetch;

const onlineStatus = vi.hoisted(() => ({ value: true }));
const warmSounds = vi.hoisted(() => vi.fn());
const renderBackgroundReader = vi.hoisted(() => vi.fn());
vi.mock('@/features/voice-call/VoiceCallOverlay', () => ({
  VoiceCallOverlay: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>End call</button>,
}));
vi.mock('@/features/voice/audio-feedback', () => ({ warmSounds }));
const connection = vi.hoisted(() => ({
  state: 'connected' as 'disconnected' | 'connecting' | 'connected' | 'reconnecting',
  reconnectAttempt: 0,
  dialogOpen: false,
  restartNotice: null as { ok: boolean; message: string } | null,
  retryNow: vi.fn(),
  restartOptions: undefined as { onRestarted?: () => void } | undefined,
}));
const goOnFromDisk = vi.hoisted(() => vi.fn());
const chatRun = vi.hoisted(() => ({ isGenerating: false, handleAbort: vi.fn() }));
vi.mock('@/hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => onlineStatus.value,
}));

const {
  settingsContext,
  uploadConfigState,
  sessionContext,
  saveFileByAgent,
  saveAllDirtyFilesByAgent,
  discardAllDirtyFilesByAgent,
  discardDirtyFilesFor,
  dirtyStateByAgent,
  topBarRenderSnapshots,
  addWorkspacePathSpy,
  setActiveFileTab,
  resyncOpenFiles,
  closeFileSpy,
  openFileSpy,
  dashboardOptions,
  chatPanelRefReady,
  lastAddToChatPromise,
  useOpenFilesMock,
} = vi.hoisted(() => {
  const settingsContext = {
    kanbanVisible: true,
    commandPaletteButtonVisible: true,
    performanceMode: false,
    showSystemResources: false,
  };
  const uploadConfigState = {
    fileReferenceEnabled: true,
  };

  const sessionContext = {
    sessions: [
      { key: 'agent:alpha:main', label: 'Alpha' },
      { key: 'agent:alpha:subagent:abc', label: 'Alpha helper' },
      { key: 'agent:bravo:main', label: 'Bravo' },
    ],
    sessionsLoading: false,
    sessionsReady: true,
    currentSession: 'agent:alpha:main',
    setCurrentSession: vi.fn(),
    busyState: {},
    agentStatus: {},
    unreadSessions: new Set<string>(),
    refreshSessions: vi.fn(),
    deleteSession: vi.fn(),
    removeAgent: vi.fn(),
    getAgentRemovalInfo: vi.fn(),
    abortSession: vi.fn(),
    spawnSession: vi.fn(),
    renameSession: vi.fn(),
    agentName: 'Nerve',
  };

  const saveFileByAgent = {
    alpha: vi.fn<[string, { reportFailure?: boolean }?], Promise<SaveResult>>(),
    bravo: vi.fn<[string, { reportFailure?: boolean }?], Promise<SaveResult>>(),
  };
  const saveAllDirtyFilesByAgent = {
    alpha: vi.fn<[], Promise<SaveAllResult>>(),
    bravo: vi.fn<[], Promise<SaveAllResult>>(),
  };
  const discardAllDirtyFilesByAgent = {
    alpha: vi.fn<[], void>(),
    bravo: vi.fn<[], void>(),
  };
  const discardDirtyFilesFor = vi.fn<[string], void>();
  const dirtyStateByAgent: Record<string, boolean> = {
    alpha: false,
    bravo: false,
  };
  const topBarRenderSnapshots: Array<{ showKanbanView?: boolean; viewMode?: string }> = [];
  const addWorkspacePathSpy = vi.fn();
  const setActiveFileTab = vi.fn();
  const resyncOpenFiles = vi.fn();
  const closeFileSpy = vi.fn();
  const openFileSpy = vi.fn();
  const dashboardOptions: {
    current: { onReconnect?: () => void; onFileChanged?: (path: string, agentId: string) => void } | undefined;
  } = { current: undefined };

  const chatPanelRefReady = { current: true, focus: vi.fn(), activeTab: 'shared.md' };
  const lastAddToChatPromise: { current: Promise<void> | undefined } = { current: undefined };
  const useOpenFilesMock = vi.fn((agentId: string) => ({
    openFiles: [{ path: 'shared.md', name: 'shared.md', content: 'draft', savedContent: 'draft', dirty: dirtyStateByAgent[agentId] ?? false }],
    activeTab: chatPanelRefReady.activeTab,
    setActiveTab: setActiveFileTab,
    openFile: openFileSpy,
    closeFile: closeFileSpy,
    updateContent: vi.fn(),
    saveFile: saveFileByAgent[agentId as keyof typeof saveFileByAgent] ?? vi.fn().mockResolvedValue({ ok: true }),
    reloadFile: vi.fn(),
    resyncOpenFiles,
    handleFileChanged: vi.fn(),
    goOnFromDisk,
    remapOpenPaths: vi.fn(),
    closeOpenPathsByPrefix: vi.fn(),
    hasDirtyFiles: dirtyStateByAgent[agentId] ?? false,
    getDirtyFilePaths: vi.fn(() => (dirtyStateByAgent[agentId] ? ['shared.md'] : [])),
    saveAllDirtyFiles: saveAllDirtyFilesByAgent[agentId as keyof typeof saveAllDirtyFilesByAgent] ?? vi.fn().mockResolvedValue({ ok: true }),
    discardAllDirtyFiles: discardAllDirtyFilesByAgent[agentId as keyof typeof discardAllDirtyFilesByAgent] ?? vi.fn(),
    discardDirtyFilesFor,
  }));

  return {
    settingsContext,
    uploadConfigState,
    sessionContext,
    saveFileByAgent,
    saveAllDirtyFilesByAgent,
    discardAllDirtyFilesByAgent,
    discardDirtyFilesFor,
    dirtyStateByAgent,
    topBarRenderSnapshots,
    addWorkspacePathSpy,
    setActiveFileTab,
    resyncOpenFiles,
    closeFileSpy,
    openFileSpy,
    dashboardOptions,
    chatPanelRefReady,
    lastAddToChatPromise,
    useOpenFilesMock,
  };
});

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    connectionState: connection.state,
    retryNow: connection.retryNow,
    connectError: null,
    reconnectAttempt: connection.reconnectAttempt,
    model: 'gpt-test',
  }),
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionContext,
}));

vi.mock('@/contexts/ChatContext', () => ({
  useChatStream: () => ({
    stream: null,
    processingStage: null,
    lastEventTimestamp: null,
    activityLog: [],
    currentToolDescription: null,
  }),
  useChatState: () => ({
    messages: [],
    isGenerating: chatRun.isGenerating,
    handleSend: vi.fn(),
    handleAbort: chatRun.handleAbort,
    handleReset: vi.fn(),
    loadMore: vi.fn(),
    hasMore: false,
    rowsAbove: [],
    olderHistory: { state: 'idle', canRead: false },
    showResetConfirm: false,
    confirmReset: vi.fn(),
    cancelReset: vi.fn(),
    ...chatOverrides,
  }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({
    soundEnabled: false,
    uiSoundVolume: 1,
    toggleSound: vi.fn(),
    ttsProvider: 'off',
    ttsModel: 'none',
    setTtsProvider: vi.fn(),
    setTtsModel: vi.fn(),
    sttProvider: 'local',
    setSttProvider: vi.fn(),
    sttInputMode: 'push-to-talk',
    setSttInputMode: vi.fn(),
    sttModel: 'whisper',
    setSttModel: vi.fn(),
    wakeWordEnabled: false,
    handleToggleWakeWord: vi.fn(),
    handleWakeWordState: vi.fn(),
    liveTranscriptionPreview: false,
    toggleLiveTranscriptionPreview: vi.fn(),
    fontSize: 15,
    toggleTelemetry: vi.fn(),
    theme: localStorage.getItem('oc-theme'),
    setTheme: vi.fn(),
    setFont: vi.fn(),
    kanbanVisible: settingsContext.kanbanVisible,
    commandPaletteButtonVisible: settingsContext.commandPaletteButtonVisible,
    performanceMode: settingsContext.performanceMode,
    showSystemResources: settingsContext.showSystemResources,
  }),
}));

/** The link the chat panel shows; its Preview button opens Canvas. */
const previewLink = vi.hoisted(() => ({ href: '' }));

vi.mock('@/hooks/useConnectionManager', () => ({
  useConnectionManager: () => ({
    dialogOpen: connection.dialogOpen,
    editableUrl: 'ws://localhost:18789/ws',
    setEditableUrl: vi.fn(),
    officialUrl: 'ws://localhost:18789/ws',
    editableToken: '',
    setEditableToken: vi.fn(),
    handleConnect: vi.fn(),
    handleReconnect: vi.fn(),
    serverSideAuth: true,
  }),
}));

vi.mock('@/hooks/useDashboardData', () => ({
  useDashboardData: (options: { onReconnect?: () => void; onFileChanged?: (path: string, agentId: string) => void }) => {
    dashboardOptions.current = options;
    return {
      memories: [],
      memoriesLoading: false,
      tokenData: null,
    };
  },
}));

vi.mock('@/hooks/useGatewayRestart', () => ({
  useGatewayRestart: (options?: { onRestarted?: () => void }) => {
    connection.restartOptions = options;
    return {
      showGatewayRestartConfirm: false,
      gatewayRestarting: false,
      gatewayRestartNotice: connection.restartNotice,
      handleGatewayRestart: vi.fn(),
      cancelGatewayRestart: vi.fn(),
      confirmGatewayRestart: vi.fn(),
      dismissNotice: vi.fn(),
    };
  },
}));

vi.mock('@/hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: vi.fn(),
}));

const paletteSessionSelect = vi.hoisted(() => ({ current: null as ((key: string) => void) | null }));
const capturedCommandActions = vi.hoisted(() => ({
  current: null as Record<string, ((...args: unknown[]) => void) | unknown> | null,
}));
/** Every onSelect the Sessions list was handed, in order: its memoized rows keep the first one they saw. */
const sessionListSelects = vi.hoisted(() => ({ seen: [] as Array<(key: string) => void> }));

vi.mock('@/features/command-palette/commands', () => ({
  createCommands: (actions: Record<string, unknown>) => {
    capturedCommandActions.current = actions;
    return [
      ...(actions.onNewSession ? [{ id: 'new-session' }] : []),
      ...(actions.onResetSession ? [{ id: 'reset' }] : []),
    ];
  },
  createAgentSwitchCommands: () => [{ id: 'previous-agent' }, { id: 'next-agent' }],
  createModelCommands: () => [],
  createSessionCommands: (_sessions: unknown, _current: unknown, _agent: unknown, onSelect: (key: string) => void) => {
    paletteSessionSelect.current = onSelect;
    return [];
  },
}));

const MockFileTreePanel = ({ onAddToChat, addToChatEnabled, resyncRequest, fileChanges, onUserSelect, onOpenFile, revealRequest, onRevealHandled }: {
  onUserSelect?: () => void;
  onOpenFile: (path: string, options?: { reveal?: boolean }) => void;
  revealRequest?: { id: number; path: string; kind: string; agentId: string } | null;
  onRevealHandled?: (id: number) => void;
  onAddToChat?: (path: string, kind: 'file' | 'directory', agentId?: string) => void | Promise<void>;
  addToChatEnabled?: boolean;
  resyncRequest?: number;
  fileChanges?: Array<{ path: string }>;
}) => (
  <>
    {addToChatEnabled ? (
      <button type="button" data-testid="file-tree-panel" onClick={() => { lastAddToChatPromise.current = Promise.resolve(onAddToChat?.('docs/note.md', 'file')); }}>
        Trigger add to chat
      </button>
    ) : <div data-testid="file-tree-panel-disabled">Add to chat disabled</div>}
    <span data-testid="file-tree-resync-request">{resyncRequest}</span>
    <button type="button" onClick={onUserSelect}>Select folder</button>
    <button type="button" onClick={() => onOpenFile('tree.md')}>Open from the tree</button>
    <button type="button" onClick={() => onOpenFile('docs/found.md', { reveal: true })}>Open from the search</button>
    <button type="button" onClick={() => onRevealHandled?.(revealRequest!.id)}>Reveal handled</button>
    <button type="button" onClick={() => onRevealHandled?.(revealRequest!.id - 1)}>Older reveal handled</button>
    <span data-testid="file-tree-reveal">{revealRequest ? `${revealRequest.kind} ${revealRequest.path} ${revealRequest.agentId}` : ''}</span>
    <span data-testid="file-tree-changes">{(fileChanges ?? []).map((change) => change.path).join(',')}</span>
  </>
);

const MockTabbedContentArea = ({ workspaceAgentId, onSaveFile, onCloseTab, onOpenWorkspacePath, onGoOnFromDisk, chatPanel, openBeads, onOpenBeadId, visible }: {
  workspaceAgentId: string;
  onOpenWorkspacePath: (path: string) => Promise<void>;
  onSaveFile: (path: string) => void;
  onCloseTab: (id: string) => void;
  onGoOnFromDisk?: (path: string, disk: { content: string; mtime: number }) => void;
  chatPanel?: ReactNode;
  openBeads?: Array<{ id: string; beadId: string }>;
  onOpenBeadId?: (target: { beadId: string }) => void;
  visible?: boolean;
}) => (
  <div data-testid="tabbed-content-area" data-visible={String(visible ?? true)}>
    {chatPanel}
    <div data-testid="workspace-agent">{workspaceAgentId}</div>
    <button type="button" onClick={() => void onOpenWorkspacePath('notes.md')}>Follow file link</button>
    <button type="button" onClick={() => onSaveFile('shared.md')}>Save shared.md</button>
    <button type="button" onClick={() => onCloseTab('shared.md')}>Close shared.md</button>
    <button type="button" onClick={() => onGoOnFromDisk?.('shared.md', { content: 'theirs', mtime: 7 })}>Keep mine shared.md</button>
    <button type="button" onClick={() => onOpenBeadId?.({ beadId: 'nerve-fms2' })}>Open bead viewer</button>
    <div data-testid="open-beads">{(openBeads ?? []).map((bead) => bead.beadId).join(',')}</div>
  </div>
);

vi.mock('@/features/file-browser', () => ({
  useOpenFiles: useOpenFilesMock,
  FileTreePanel: MockFileTreePanel,
  TabbedContentArea: MockTabbedContentArea,
}));
vi.mock('@/features/file-browser/hooks/useOpenFiles', () => ({
  useOpenFiles: useOpenFilesMock,
}));
vi.mock('@/features/file-browser/FileTreePanel', () => ({
  FileTreePanel: MockFileTreePanel,
}));
vi.mock('@/features/file-browser/TabbedContentArea', () => ({
  TabbedContentArea: MockTabbedContentArea,
}));

vi.mock('@/features/connect/ConnectDialog', () => ({
  ConnectDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="connect-dialog" /> : null),
}));

vi.mock('@/components/TopBar', () => ({
  TopBar: ({
    showKanbanView,
    viewMode,
    onSettings,
    extraActions,
    onViewModeChange,
    mobilePanelButtonsVisible,
    sessionsPanel,
    workspacePanel,
    unsavedModels,
    back,
    only,
    onShowOnly,
    asPages,
    onPanelChange,
  }: {
    asPages?: boolean;
    onPanelChange?: (panel: 'usage' | null) => void;
    back?: { label: string; onClick: () => void } | null;
    only?: 'failed' | 'working' | null;
    onShowOnly?: (kind: 'failed' | 'working') => void;
    showKanbanView?: boolean;
    viewMode?: string;
    onSettings?: () => void;
    extraActions?: ReactNode;
    onViewModeChange?: (mode: 'attention' | 'chat' | 'kanban') => void;
    mobilePanelButtonsVisible?: boolean;
    sessionsPanel?: ReactNode | ((closePanel: () => void) => ReactNode);
    workspacePanel?: ReactNode | ((closePanel: () => void) => ReactNode);
    unsavedModels?: number;
  }) => {
    // The compact Sessions dropdown, open from the start; its closePanel shuts it as the real bar's does
    const [sessionsOpen, setSessionsOpen] = useState(true);
    const [workspaceOpen, setWorkspaceOpen] = useState(true);
    topBarRenderSnapshots.push({ showKanbanView, viewMode } as { showKanbanView?: boolean; viewMode?: string });
    return (
      <div>
        <div data-testid="topbar-show-kanban">{String(showKanbanView ?? true)}</div>
        <div data-testid="topbar-view-mode">{viewMode ?? 'chat'}</div>
        <button type="button" onClick={() => onSettings?.()}>Open settings</button>
        {extraActions}
        <button type="button" onClick={() => onViewModeChange?.('chat')}>Chat chip</button>
        {back && <button type="button" onClick={back.onClick}>{back.label}</button>}
        <button type="button" data-testid="show-failed" aria-pressed={only === 'failed'} onClick={() => onShowOnly?.('failed')}>Failed count</button>
        <button type="button" onClick={() => onViewModeChange?.('attention')}>Attention chip</button>
        <span data-testid="unsaved-models">{unsavedModels}</span>
        <button type="button" onClick={() => onPanelChange?.('usage')}>{asPages ? 'Open a page' : 'Open a window'}</button>
        <button type="button" onClick={() => onPanelChange?.(null)}>Close what is open</button>
        {mobilePanelButtonsVisible && workspaceOpen && typeof workspacePanel === 'function' && (
          <div data-testid="topbar-workspace-panel">{workspacePanel(() => setWorkspaceOpen(false))}</div>
        )}
        {mobilePanelButtonsVisible && sessionsOpen && typeof sessionsPanel === 'function' && (
          <div data-testid="topbar-sessions-panel">{sessionsPanel(() => setSessionsOpen(false))}</div>
        )}
      </div>
    );
  },
}));

vi.mock('@/features/attention/BoardFleetReader', () => ({
  BoardFleetReader: ({ active }: { active: boolean }) => {
    renderBackgroundReader();
    return active ? <div data-testid="background-counts" /> : null;
  },
}));

vi.mock('@/features/attention/AttentionView', () => ({
  AttentionView: ({ active, onOpen }: {
    active: boolean;
    onOpen: (target: { type: string; [key: string]: unknown }) => void;
  }) => (
    <div data-testid="attention-view" data-active={String(active)}>
      <button type="button" onClick={() => onOpen({ type: 'session', key: 'agent:alpha:main' })}>Open attention session</button>
      <button type="button" onClick={() => onOpen({ type: 'session', key: 'agent:bravo:main' })}>Open attention other agent</button>
      <button type="button" onClick={() => onOpen({ type: 'proposal', id: 'p1' })}>Open attention proposal</button>
    </div>
  ),
}));

/** Pins the landing view to chat for tests about the chat room (a cold load lands on Attention). */
function seedChatLanding() {
  localStorage.setItem('nerve:viewMode', 'chat');
  localStorage.setItem('nerve:attention:introduced', '1');
}

vi.mock('@/components/StatusBar', () => ({
  StatusBar: ({ contextTokens, showResources, onOpenResources }: { contextTokens?: number; showResources?: boolean; onOpenResources?: () => void }) => (
    <div data-testid="status-bar" data-context-tokens={contextTokens}>
      {showResources && <button type="button" onClick={onOpenResources}>Host readout</button>}
    </div>
  ),
}));

vi.mock('@/components/ConfirmDialog', () => ({
  ConfirmDialog: ({ open, title, message, confirmLabel, cancelLabel, alternateLabel, busy, onConfirm, onAlternate, onCancel }: {
    open: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    alternateLabel?: string;
    busy?: boolean;
    onConfirm: () => void;
    onAlternate?: () => void;
    onCancel: () => void;
  }) => (open ? (
    <div role="alertdialog" aria-label={title}>
      <p>{message}</p>
      <button type="button" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
      {alternateLabel && <button type="button" disabled={busy} onClick={onAlternate}>{alternateLabel}</button>}
      <button type="button" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  ) : null),
}));

const { questionsMock } = vi.hoisted(() => ({ questionsMock: { current: null as unknown } }));
vi.mock('@/features/questions/QuestionsContext', async (load) => ({
  ...await load<typeof import('@/features/questions/QuestionsContext')>(),
  useAskedQuestions: () => questionsMock.current,
}));
vi.mock('@/features/chat/ChatPanel', () => ({
  ChatPanel: forwardRef((props: {
    pathLinkPrefixes?: string[];
    onOpenBeadId?: (target: { beadId: string; workspaceAgentId?: string }) => void;
    showCommandPaletteButton?: boolean;
    onOpenCommandPalette?: () => void;
    isMobileTopBarHidden?: boolean;
    onToggleMobileTopBar?: () => void;
    agentName?: string;
    title?: string;
    kind?: string;
    agentLetters?: string;
    waits?: { asks: boolean };
    needs?: { questions: readonly { id: string }[] };
    messages?: readonly { questionSummary?: { id: string } }[];
  }, ref) => {
    useImperativeHandle(ref, () => (chatPanelRefReady.current ? {
      focusInput: chatPanelRefReady.focus,
      addWorkspacePath: addWorkspacePathSpy,
    } : null as unknown as { focusInput: () => void; addWorkspacePath: typeof addWorkspacePathSpy }));

    return (
      <>
        <div
          data-testid="chat-room-names"
          data-prefixes={props.pathLinkPrefixes?.join(',')}
          data-agent-name={props.agentName ?? ''}
          data-title={props.title ?? ''}
          data-kind={props.kind ?? ''}
          data-letters={props.agentLetters ?? ''}
          data-asks={String(props.waits?.asks)}
          data-questions={props.needs?.questions.map((question) => question.id).join(',')}
          data-answered={props.messages?.flatMap((message) => message.questionSummary?.id ?? []).join(',')}
        />
        <PreviewAction href={previewLink.href} />
        {props.showCommandPaletteButton
          ? <button type="button" data-testid="chatbox-command-trigger" aria-label="Open command palette" onClick={() => props.onOpenCommandPalette?.()}>Open Commands From Composer</button>
          : null}
        {props.onToggleMobileTopBar
          ? <button type="button" aria-label="Hide header controls" onClick={() => props.onToggleMobileTopBar?.()}>Hide header controls</button>
          : null}
      </>
    );
  }),
}));

vi.mock('@/components/ResizablePanels', () => ({
  ResizablePanels: ({ left, right }: { left: ReactNode; right: ReactNode }) => (
    <div>
      <div>{left}</div>
      <div>{right}</div>
    </div>
  ),
}));

vi.mock('@/components/PanelErrorBoundary', () => ({
  PanelErrorBoundary: ({ children, name }: { children: ReactNode; name: string }) => (
    <div data-panel-error-boundary={name} style={{ display: 'contents' }}>
      {children}
    </div>
  ),
}));

vi.mock('@/features/sessions/SpawnAgentDialog', () => ({
  SpawnAgentDialog: () => null,
}));

vi.mock('@/features/settings/SettingsDrawer', () => ({
  SettingsDrawer: ({ open, onClose, focus, models }: { open: boolean; onClose: () => void; focus?: { id: number; section: string } | null; models?: ReactNode }) => (open ? (
    <div role="dialog" aria-modal="true" aria-label="Settings">
      <span data-testid="settings-focus">{focus ? `${focus.section}:${focus.id}` : 'none'}</span>
      <button type="button" onClick={onClose}>Close settings</button>
      {focus?.section === 'models' && models}
    </div>
  ) : null),
}));

vi.mock('@/features/command-palette/CommandPalette', () => ({
  CommandPalette: ({ open, commands }: { open: boolean; commands?: Array<{ id: string }> }) => (
    <div data-testid="command-palette-state" data-command-ids={(commands ?? []).map((command) => command.id).join(' ')}>
      {open ? 'open' : 'closed'}
    </div>
  ),
}));

vi.mock('@/features/models/ModelsView', () => ({
  // What is typed here stands for changes nobody saved yet: it is kept where the app says.
  ModelsView: ({ keep, request, onUnsaved }: { keep: { current: unknown }; request: object | null; onUnsaved: (count: number) => void }) => (
    <div data-testid="models-view" data-request={JSON.stringify(request)}>
      <input aria-label="A change" defaultValue={String(keep.current ?? '')} onChange={(event) => { keep.current = event.target.value; onUnsaved(event.target.value.length); }} />
    </div>
  ),
}));


vi.mock('@/features/sessions/SessionList', () => ({
  SessionList: ({ onSelect, onSpawn, onRemoveAgent, onOpenModels }: {
    onSelect: (key: string) => void;
    onOpenModels?: (agentId: string) => void;
    onRemoveAgent?: (agentId: string, opts: { deleteFiles: boolean }) => Promise<void>;
    onSpawn?: (opts: { kind: 'root' | 'subagent'; agentName?: string; parentSessionKey?: string; task: string; model: string; thinking: string; cleanup?: string }) => Promise<void>;
  }) => {
    if (!sessionListSelects.seen.includes(onSelect)) sessionListSelects.seen.push(onSelect);
    return (
    <div>
      <button type="button" onClick={() => onSelect('agent:bravo:main')}>Select Bravo</button>
      {onOpenModels && <button type="button" onClick={() => onOpenModels('bravo')}>Models of Bravo</button>}
      <button type="button" onClick={() => onSelect('agent:alpha:subagent:abc')}>Select Alpha Subagent</button>
      {onRemoveAgent && ['alpha', 'bravo'].map((agentId) => (
        <button
          key={agentId}
          type="button"
          onClick={() => {
            onRemoveAgent(agentId, { deleteFiles: false }).catch((err: Error) => {
              document.body.dataset.removeError = err.message;
            });
          }}
        >
          {`Remove ${agentId}`}
        </button>
      ))}
      {onSpawn && (
        <button
          type="button"
          onClick={() => onSpawn({
            kind: 'root',
            agentName: 'Charlie',
            task: 'Investigate workspace guard',
            model: 'test-model',
            thinking: 'medium',
          })}
        >
          Spawn Root Charlie
        </button>
      )}
      {onSpawn && (
        <button
          type="button"
          onClick={() => onSpawn({
            kind: 'subagent',
            parentSessionKey: 'agent:bravo:main',
            task: 'Help bravo',
            model: 'test-model',
            thinking: 'medium',
            cleanup: 'keep',
          })}
        >
          Spawn Bravo Subagent
        </button>
      )}
    </div>
    );
  },
}));

vi.mock('@/features/workspace/WorkspacePanel', () => ({
  WorkspacePanel: ({ agents, inView, onOpenCronModels, onOpenPath }: { agents: ReactNode; inView?: boolean; onOpenCronModels?: (cronId: string) => void; onOpenPath?: (path: string) => void }) => (
    <>
      <span data-testid="panel-in-view">{String(inView)}</span>
      {agents}
      {onOpenCronModels && <button type="button" onClick={() => onOpenCronModels('c1')}>Model of a cron</button>}
      <button type="button" onClick={() => onOpenPath?.('notes/plan.md')}>A file in a note</button>
    </>
  ),
}));

vi.mock('@/features/kanban/KanbanPanel', async () => {
  const { KanbanHeader } = await import('@/features/kanban/KanbanHeader');
  const linkedProposals = [{
    id: 'p-9',
    type: 'create' as const,
    payload: { title: 'Linked proposal' },
    proposedBy: 'agent:alpha',
    proposedAt: 1,
    status: 'pending' as const,
    version: 1,
  }];

  return {
    KanbanPanel: ({
      initialTaskId,
      onOpenRun,
      initialProposalId,
      createTaskRequest,
      onCreateTaskRequestConsumed,
    }: {
      initialTaskId?: string | null;
      onOpenRun?: (id: string, session: string, filters: object) => void;
      initialProposalId?: string | null;
      createTaskRequest?: number | null;
      onCreateTaskRequestConsumed?: () => void;
    }) => (
      <div
        data-testid="kanban-panel"
        data-initial-task-id={initialTaskId ?? ''}
        data-initial-proposal-id={initialProposalId ?? ''}
        data-create-task-request={createTaskRequest ?? ''}
      >
        {initialTaskId && onOpenRun && (
          <button type="button" onClick={() => onOpenRun(initialTaskId, 'agent:alpha:subagent:run', {})}>Open run chat</button>
        )}
        {createTaskRequest != null ? (
          <button type="button" onClick={onCreateTaskRequestConsumed}>Consume create request</button>
        ) : null}
        {initialProposalId ? (
          <KanbanHeader
            filters={{ q: '', priority: [], assignee: '', labels: [] }}
            onFiltersChange={vi.fn()}
            statusCounts={{}}
            onCreateTask={vi.fn()}
            proposals={linkedProposals}
            pendingProposalCount={linkedProposals.length}
            highlightProposalId={initialProposalId}
          />
        ) : null}
      </div>
    ),
  };
});

beforeEach(() => {
  onlineStatus.value = true;
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes('/api/upload-config')) {
      return {
        ok: true,
        json: async () => ({
          twoModeEnabled: false,
          inlineEnabled: true,
          fileReferenceEnabled: uploadConfigState.fileReferenceEnabled,
          inlineAttachmentMaxMb: 4,
        }),
      } as Response;
    }

    if (url.includes('/api/workspace/chatPathLinks')) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ ok: false }),
      } as Response;
    }

    return {
      ok: true,
      json: async () => ({}),
    } as Response;
  }) as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('App file workspace scoping', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    sessionContext.setCurrentSession.mockReset();
    sessionContext.spawnSession.mockReset();
    Object.values(saveFileByAgent).forEach((mockFn) => mockFn.mockReset());
    Object.values(saveAllDirtyFilesByAgent).forEach((mockFn) => mockFn.mockReset());
    Object.values(discardAllDirtyFilesByAgent).forEach((mockFn) => mockFn.mockReset());
    addWorkspacePathSpy.mockReset();
    resyncOpenFiles.mockReset();
    uploadConfigState.fileReferenceEnabled = true;
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
    settingsContext.kanbanVisible = true;
    settingsContext.showSystemResources = false;
    topBarRenderSnapshots.length = 0;
    chatPanelRefReady.current = true;
    lastAddToChatPromise.current = undefined;
    useOpenFilesMock.mockClear();

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it.each(['main', 'ops'])('waits for the first list before reading the only workspace (%s)', async (agentId) => {
    const original = sessionContext.sessions;
    onTestFinished(() => {
      sessionContext.sessions = original;
      sessionContext.sessionsReady = true;
    });
    sessionContext.currentSession = '';
    sessionContext.sessions = [];
    sessionContext.sessionsReady = false;
    const { rerender } = render(<App />);
    await screen.findByTestId('workspace-agent');
    const reads = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter(url => url.includes('agentId='));
    expect(reads()).toEqual([]);
    expect(useOpenFilesMock).toHaveBeenLastCalledWith('');
    expect(screen.queryByTestId('file-tree-resync-request')).toBeNull();

    sessionContext.sessionsReady = true;
    sessionContext.currentSession = `agent:${agentId}:main`;
    sessionContext.sessions = [{ key: sessionContext.currentSession, label: agentId }];
    rerender(<App />);
    await screen.findByTestId('file-tree-resync-request');
    expect(useOpenFilesMock).toHaveBeenLastCalledWith(agentId);
    expect(reads()).toEqual([`/api/workspace/chatPathLinks?agentId=${agentId}`]);
  });

  it('ignores a previous workspace’s late link configuration after switching agents', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const config = (prefix: string) => ({
      ok: true,
      json: async () => ({ ok: true, content: JSON.stringify({ prefixes: [prefix] }) }),
    }) as Response;
    const fallback = global.fetch;
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('chatPathLinks?agentId=alpha')) return pending;
      if (String(input).endsWith('chatPathLinks?agentId=bravo')) return config('/bravo/');
      return fallback(input);
    });
    const { rerender } = render(<App />);
    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);
    await waitFor(() => expect(screen.getByTestId('chat-room-names')).toHaveAttribute('data-prefixes', expect.stringContaining('/bravo/')));
    await act(async () => finish(config('/alpha/')));
    expect(screen.getByTestId('chat-room-names')).toHaveAttribute('data-prefixes', expect.stringContaining('/bravo/'));
  });

  it('passes the active workspace agent through add-to-chat requests from the file tree', async () => {
    sessionContext.currentSession = 'agent:bravo:main';

    render(<App />);

    await screen.findByTestId('chat-room-names');
    fireEvent.click(await screen.findByRole('button', { name: 'Trigger add to chat' }));

    expect(addWorkspacePathSpy).toHaveBeenCalledWith('docs/note.md', 'file', 'bravo');
  });

  it('queues add-to-chat clicks made before lazy ChatPanel attaches and flushes them once ready', async () => {
    sessionContext.currentSession = 'agent:bravo:main';
    chatPanelRefReady.current = false;

    const { rerender } = render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Trigger add to chat' }));
    expect(addWorkspacePathSpy).not.toHaveBeenCalled();

    chatPanelRefReady.current = true;
    rerender(<App />);

    await waitFor(() => {
      expect(addWorkspacePathSpy).toHaveBeenCalledWith('docs/note.md', 'file', 'bravo');
    });
    await expect(lastAddToChatPromise.current).resolves.toBeUndefined();
  });

  it('propagates add-to-chat rejections back to FileTreePanel both when queued and when mounted', async () => {
    sessionContext.currentSession = 'agent:bravo:main';
    chatPanelRefReady.current = false;
    addWorkspacePathSpy.mockRejectedValueOnce(new Error('Queued failure'));

    const { rerender } = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Trigger add to chat' }));
    const queuedPromise = lastAddToChatPromise.current;
    // Attach rejection assertion before flushing so Node never sees an unhandled rejection.
    const queuedCheck = expect(queuedPromise).rejects.toThrow('Queued failure');

    chatPanelRefReady.current = true;
    rerender(<App />);
    await queuedCheck;

    addWorkspacePathSpy.mockRejectedValueOnce(new Error('Mounted failure'));
    fireEvent.click(screen.getByRole('button', { name: 'Trigger add to chat' }));
    await expect(lastAddToChatPromise.current).rejects.toThrow('Mounted failure');
  });

  it('does not expose add-to-chat from the file tree when file references are disabled', async () => {
    uploadConfigState.fileReferenceEnabled = false;

    render(<App />);

    await screen.findByTestId('file-tree-panel-disabled');
    expect(screen.queryByRole('button', { name: 'Trigger add to chat' })).not.toBeInTheDocument();
    expect(addWorkspacePathSpy).not.toHaveBeenCalled();
  });

  it('retries upload-config after a transient failure before hiding add-to-chat', async () => {
    vi.useFakeTimers();
    let uploadConfigAttempts = 0;

    try {
      global.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.includes('/api/upload-config')) {
          uploadConfigAttempts += 1;
          if (uploadConfigAttempts === 1) {
            throw new Error('temporary upload-config failure');
          }

          return {
            ok: true,
            json: async () => ({
              twoModeEnabled: false,
              inlineEnabled: true,
              fileReferenceEnabled: true,
              inlineAttachmentMaxMb: 4,
            }),
          } as Response;
        }

        if (url.includes('/api/workspace/chatPathLinks')) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ ok: false }),
          } as Response;
        }

        return {
          ok: true,
          json: async () => ({}),
        } as Response;
      }) as typeof fetch;

      render(<App />);
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByTestId('file-tree-panel-disabled')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Trigger add to chat' })).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(screen.getByRole('button', { name: 'Trigger add to chat' })).toBeInTheDocument();
      expect(uploadConfigAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the open tabs and the tree again when the event stream is back after a drop', async () => {
    render(<App />);

    const treeRequest = await screen.findByTestId('file-tree-resync-request');
    expect(treeRequest).toHaveTextContent('0');
    expect(resyncOpenFiles).not.toHaveBeenCalled();

    act(() => {
      dashboardOptions.current?.onReconnect?.();
    });

    expect(resyncOpenFiles).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('file-tree-resync-request')).toHaveTextContent('1');
  });

  it('hands the tree every file change that lands together, not only the last', async () => {
    render(<App />);
    await screen.findByTestId('file-tree-changes');

    act(() => {
      dashboardOptions.current?.onFileChanged?.('reports', 'main');
      dashboardOptions.current?.onFileChanged?.('reports/today.md', 'main');
    });

    expect(screen.getByTestId('file-tree-changes')).toHaveTextContent('reports,reports/today.md');
  });

  // The conflict notice itself lives on the tab (TabbedContentArea and useOpenFiles tests); here only the wiring.
  it('goes on from the disk version when the operator picks Keep mine, and saves only when asked', async () => {
    saveFileByAgent.alpha.mockResolvedValue({ ok: false, conflict: true });
    saveFileByAgent.bravo.mockResolvedValue({ ok: true });

    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Save shared.md' }));
    await waitFor(() => expect(saveFileByAgent.alpha).toHaveBeenCalledTimes(1));
    expect(saveFileByAgent.alpha).toHaveBeenLastCalledWith('shared.md', { reportFailure: true });

    fireEvent.click(screen.getByRole('button', { name: 'Keep mine shared.md' }));
    expect(goOnFromDisk).toHaveBeenCalledWith('shared.md', { content: 'theirs', mtime: 7 });
    expect(saveFileByAgent.alpha).toHaveBeenCalledTimes(1);
    expect(saveFileByAgent.bravo).not.toHaveBeenCalled();
  });
});

describe('App closing a file tab with unsaved edits', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    uploadConfigState.fileReferenceEnabled = true;
    Object.values(saveFileByAgent).forEach((mockFn) => mockFn.mockReset());
    closeFileSpy.mockReset();
    openFileSpy.mockReset();
    setActiveFileTab.mockReset();
    dirtyStateByAgent.alpha = true;
    dirtyStateByAgent.bravo = false;
  });

  it('reveals a picked session over an open editor without closing its draft', async () => {
    render(<App />);
    act(() => paletteSessionSelect.current?.('agent:alpha:subagent:abc'));
    await waitFor(() => expect(setActiveFileTab).toHaveBeenCalledWith('chat'));
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:subagent:abc');
    expect(closeFileSpy).not.toHaveBeenCalled();
  });

  it('ignores a late link after the user selects a folder', async () => {
    let finish!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    render(<App />);
    const link = await screen.findByRole('button', { name: 'Follow file link' });
    const folder = await screen.findByRole('button', { name: 'Select folder' });
    vi.mocked(fetch).mockReturnValueOnce(response);
    fireEvent.click(link);
    fireEvent.click(folder);
    await act(async () => { finish(Response.json({ ok: true, path: 'old.md', type: 'file' })); });
    expect(openFileSpy).not.toHaveBeenCalled();
  });

  it('keeps the most recent link when an earlier file lookup arrives late', async () => {
    let finish!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    render(<App />);
    const link = await screen.findByRole('button', { name: 'Follow file link' });
    vi.mocked(fetch).mockReturnValueOnce(response).mockResolvedValueOnce(
      Response.json({ ok: true, path: 'latest.md', type: 'file' }),
    );
    fireEvent.click(link);
    fireEvent.click(link);
    await waitFor(() => expect(openFileSpy).toHaveBeenCalledWith('latest.md'));
    await act(async () => { finish(Response.json({ ok: true, path: 'old.md', type: 'file' })); });
    expect(openFileSpy).toHaveBeenCalledTimes(1);
  });

  it('ignores a file link that resolves after switching workspaces', async () => {
    let finish!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    const { rerender } = render(<App />);
    const link = await screen.findByRole('button', { name: 'Follow file link' });
    const file = { ok: true, path: 'notes.md', type: 'file' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(file));
    fireEvent.click(link);
    await waitFor(() => expect(openFileSpy).toHaveBeenCalledWith('notes.md'));
    openFileSpy.mockClear();
    vi.mocked(fetch).mockReturnValueOnce(response);
    fireEvent.click(link);
    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);
    await act(async () => {
      finish(Response.json(file));
    });
    expect(openFileSpy).not.toHaveBeenCalled();
  });

  it('drops a pending close when another agent also has a dirty tab with that name', async () => {
    let finish!: (result: SaveResult) => void;
    saveFileByAgent.alpha.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    dirtyStateByAgent.bravo = true;
    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await act(async () => { finish({ ok: true }); });
    expect(closeFileSpy).not.toHaveBeenCalled();
    expect(saveFileByAgent.bravo).not.toHaveBeenCalled();
  });

  it('closes a tab without edits at once', async () => {
    dirtyStateByAgent.alpha = false;

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));

    expect(closeFileSpy).toHaveBeenCalledWith('shared.md');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('asks before closing a tab with edits, and Cancel keeps the tab and its edits', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));

    expect(await screen.findByRole('alertdialog', { name: 'This file is not saved' })).toHaveTextContent('shared.md has unsaved changes');
    expect(closeFileSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(closeFileSpy).not.toHaveBeenCalled();
    expect(saveFileByAgent.alpha).not.toHaveBeenCalled();
  });

  it('Discard closes the tab without saving', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));

    expect(closeFileSpy).toHaveBeenCalledWith('shared.md');
    expect(saveFileByAgent.alpha).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('Save closes the tab only after the save has gone through', async () => {
    let finishSave!: (result: { ok: boolean }) => void;
    saveFileByAgent.alpha.mockReturnValue(new Promise((resolve) => { finishSave = resolve; }));

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));

    expect(saveFileByAgent.alpha).toHaveBeenCalledWith('shared.md');
    expect(closeFileSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    await act(async () => { finishSave({ ok: true }); });

    expect(closeFileSpy).toHaveBeenCalledWith('shared.md');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('keeps the tab open and brings it forward when the save meets a newer version on disk', async () => {
    saveFileByAgent.alpha.mockResolvedValue({ ok: false, conflict: true });

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));

    await waitFor(() => expect(setActiveFileTab).toHaveBeenCalledWith('shared.md'));
    expect(closeFileSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('keeps the tab and the dialog open, saying so, when the save fails, and a retry can close it', async () => {
    saveFileByAgent.alpha.mockResolvedValueOnce({ ok: false });

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Could not save shared.md. Try again, or discard its changes.')).toBeInTheDocument();
    expect(closeFileSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    saveFileByAgent.alpha.mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(closeFileSpy).toHaveBeenCalledWith('shared.md'));
    expect(saveFileByAgent.alpha).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('does not show an earlier save failure the next time the dialog opens', async () => {
    saveFileByAgent.alpha.mockResolvedValueOnce({ ok: false });

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close shared.md' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await screen.findByText(/Could not save shared.md/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Close shared.md' }));

    expect(screen.getByRole('alertdialog')).toHaveTextContent('shared.md has unsaved changes');
    expect(screen.queryByText(/Could not save/)).not.toBeInTheDocument();
  });
});

describe('App page unload with unsaved edits', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
  });

  const askedBeforeUnload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('asks before a reload only while some open file has unsaved edits', () => {
    const { rerender } = render(<App />);
    expect(askedBeforeUnload()).toBe(false);

    dirtyStateByAgent.alpha = true;
    rerender(<App />);
    expect(askedBeforeUnload()).toBe(true);

    dirtyStateByAgent.alpha = false;
    rerender(<App />);
    expect(askedBeforeUnload()).toBe(false);
  });

  it('stops asking once the app is gone', () => {
    dirtyStateByAgent.alpha = true;
    const { unmount } = render(<App />);
    expect(askedBeforeUnload()).toBe(true);

    unmount();
    expect(askedBeforeUnload()).toBe(false);
  });
});

describe('App bead tab workspace scoping', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    sessionContext.setCurrentSession.mockReset();
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('shows bead tabs only for the active workspace and drops them immediately on workspace switch', () => {
    const { rerender } = render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Open bead viewer' }));
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');

    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);

    expect(screen.getByTestId('workspace-agent')).toHaveTextContent('bravo');
    expect(screen.getByTestId('open-beads')).toHaveTextContent('');

    sessionContext.currentSession = 'agent:alpha:main';
    rerender(<App />);

    expect(screen.getByTestId('workspace-agent')).toHaveTextContent('alpha');
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');
  });

  it('creates distinct shorthand bead tabs per workspace instead of deduping across hidden tabs', () => {
    const { rerender } = render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Open bead viewer' }));
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');

    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);
    expect(screen.getByTestId('open-beads')).toHaveTextContent('');

    fireEvent.click(screen.getByRole('button', { name: 'Open bead viewer' }));
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');

    sessionContext.currentSession = 'agent:alpha:main';
    rerender(<App />);
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');

    sessionContext.currentSession = 'agent:bravo:main';
    rerender(<App />);
    expect(screen.getByTestId('open-beads')).toHaveTextContent('nerve-fms2');
  });
});

describe('App workspace switch guard', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    uploadConfigState.fileReferenceEnabled = true;
    sessionContext.setCurrentSession.mockReset();
    sessionContext.spawnSession.mockReset();
    Object.values(saveAllDirtyFilesByAgent).forEach((mockFn) => mockFn.mockReset());
    Object.values(discardAllDirtyFilesByAgent).forEach((mockFn) => mockFn.mockReset());
    dirtyStateByAgent.alpha = true;
    dirtyStateByAgent.bravo = false;
    saveAllDirtyFilesByAgent.alpha.mockResolvedValue({ ok: true });
    discardDirtyFilesFor.mockReset();
    sessionListSelects.seen.length = 0;
  });

  it('does not guard same-agent subagent navigation', () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Select Alpha Subagent' }));

    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:subagent:abc');
    expect(screen.queryByText('Some files are not saved')).not.toBeInTheDocument();
  });

  it('waits for the destination workspace before selecting Chat after Save and switch', async () => {
    const view = render(<App />);
    setActiveFileTab.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Select Bravo' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save and switch' }));
    await waitFor(() => expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main'));
    expect(setActiveFileTab).not.toHaveBeenCalled();
    sessionContext.currentSession = 'agent:bravo:main';
    view.rerender(<App />);
    expect(setActiveFileTab).toHaveBeenCalledExactlyOnceWith('chat');
  });

  it('guards cross-agent session selection until save and switch completes', async () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Select Bravo' }));

    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
    expect(await screen.findByText('Some files are not saved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => {
      expect(saveAllDirtyFilesByAgent.alpha).toHaveBeenCalledTimes(1);
      expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main');
    });
  });

  // The Sessions list keeps an idle row as it was drawn, so the handler a row first received
  // is the one it calls for the rest of the page's life.
  it('hands the Sessions list one select handler, however the page changes', () => {
    dirtyStateByAgent.alpha = false;
    const { rerender } = render(<App />);

    dirtyStateByAgent.alpha = true;
    sessionContext.currentSession = 'agent:alpha:subagent:abc';
    rerender(<App />);

    expect(sessionListSelects.seen).toHaveLength(1);
  });

  it('asks before leaving edits made after a row was last drawn', () => {
    dirtyStateByAgent.alpha = false;
    const { rerender } = render(<App />);
    const rowSelect = sessionListSelects.seen[0];

    dirtyStateByAgent.alpha = true;
    rerender(<App />);
    act(() => rowSelect('agent:bravo:main'));

    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();
  });

  it('does not ask over edits that were saved after a row was last drawn', () => {
    const { rerender } = render(<App />);
    const rowSelect = sessionListSelects.seen[0];

    dirtyStateByAgent.alpha = false;
    rerender(<App />);
    act(() => rowSelect('agent:bravo:main'));

    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main');
    expect(screen.queryByText('Some files are not saved')).not.toBeInTheDocument();
  });

  it('lets the user cancel a guarded switch without mutating anything', () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Select Bravo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(saveAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
    expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
  });

  describe('staging a saved note', () => {
    beforeEach(() => {
      const server = createTestServer();
      server.reset([makeNote({ text: 'A saved note' })]);
      global.fetch = server.fetch;
      chatPanelRefReady.activeTab = 'chat';
      chatPanelRefReady.focus.mockClear();
      mockViewport(false);
    });

    afterEach(() => {
      previewLink.href = '';
      chatPanelRefReady.activeTab = 'shared.md';
      chatPanelRefReady.current = true;
      clearComposerDrafts();
    });

    it('keeps source edits when the recipient has a slash draft', async () => {
      composerDraftFor('agent:bravo:main').update({ text: '/help' });
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
      fireEvent.keyDown(await screen.findByRole('button', { name: 'Send to agent' }), { key: 'Enter' });
      const recipients = await screen.findAllByRole('menuitemradio');
      fireEvent.click(recipients[1]);
      fireEvent.click(await screen.findByRole('button', { name: 'Discard and switch' }));
      expect(await screen.findByText(/Finish what is in the chat composer/)).toBeInTheDocument();
      expect(discardDirtyFilesFor).not.toHaveBeenCalled();
      expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
      expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
    });

    it('keeps focus in the composer when attaching closes a preview', async () => {
      previewLink.href = demoTiming.path;
      render(<><App /><textarea aria-label="Test composer" /></>);
      const composer = screen.getByLabelText('Test composer');
      chatPanelRefReady.focus.mockImplementationOnce(() => composer.focus());
      fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
      expect(await screen.findByRole('region', { name: 'Canvas' })).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Attach as context' }));
      await waitFor(() => expect(chatPanelRefReady.focus).toHaveBeenCalledOnce());
      await new Promise(requestAnimationFrame);
      expect(screen.queryByRole('region', { name: 'Canvas', hidden: true })).toBeNull();
      expect(composer).toHaveFocus();
    });

    it('focuses once when Chat attaches after staging', async () => {
      chatPanelRefReady.current = false;
      const { rerender } = render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Attach as context' }));
      await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Notes' })).toBeNull());
      expect(composerDraftFor('agent:alpha:main').read().text).toContain('A saved note');
      chatPanelRefReady.current = true;
      rerender(<App />);
      rerender(<App />);
      expect(chatPanelRefReady.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('discards the source workspace after switching when requested', async () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Select Bravo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));

    await waitFor(() => {
      expect(discardDirtyFilesFor).toHaveBeenCalledExactlyOnceWith('alpha');
      expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main');
    });
  });

  it('stays on the current agent and surfaces an error when save and switch fails', async () => {
    saveAllDirtyFilesByAgent.alpha.mockResolvedValue({ ok: false, failedPath: 'shared.md', conflict: true });

    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Select Bravo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => {
      expect(saveAllDirtyFilesByAgent.alpha).toHaveBeenCalledTimes(1);
    });

    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('shared.md');
  });

  it('guards removing the current agent until save and remove completes', async () => {
    sessionContext.removeAgent.mockReset().mockResolvedValue(undefined);
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));

    expect(sessionContext.removeAgent).not.toHaveBeenCalled();
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => {
      expect(saveAllDirtyFilesByAgent.alpha).toHaveBeenCalledTimes(1);
      expect(sessionContext.removeAgent).toHaveBeenCalledWith('alpha', { deleteFiles: false });
    });
  });

  it('removes nothing when the user cancels removing the current agent', async () => {
    sessionContext.removeAgent.mockReset().mockResolvedValue(undefined);
    delete document.body.dataset.removeError;
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(document.body.dataset.removeError).toMatch(/Nothing was removed/));
    expect(sessionContext.removeAgent).not.toHaveBeenCalled();
    expect(saveAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
    expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
  });

  it('guards removing the current agent even when no other agent has a session to switch to', async () => {
    sessionContext.removeAgent.mockReset().mockResolvedValue(undefined);
    const allSessions = sessionContext.sessions;
    sessionContext.sessions = allSessions.filter((session) => session.key.startsWith('agent:alpha:'));
    onTestFinished(() => {
      sessionContext.sessions = allSessions;
    });
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));

    expect(sessionContext.removeAgent).not.toHaveBeenCalled();
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));

    await waitFor(() => {
      expect(sessionContext.removeAgent).toHaveBeenCalledWith('alpha', { deleteFiles: false });
      expect(discardDirtyFilesFor).toHaveBeenCalledWith('alpha');
    });
    expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
  });

  it('discards the removed agent edits only after the gateway accepted the removal', async () => {
    const order: string[] = [];
    discardDirtyFilesFor.mockReset().mockImplementation(() => { order.push('discard'); });
    sessionContext.removeAgent.mockReset().mockImplementation(async () => { order.push('remove'); });
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));

    await waitFor(() => expect(order).toEqual(['remove', 'discard']));
    expect(discardDirtyFilesFor).toHaveBeenCalledWith('alpha');
    expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
  });

  it('keeps the edits when the gateway refuses a removal after Discard', async () => {
    discardDirtyFilesFor.mockReset();
    delete document.body.dataset.removeError;
    sessionContext.removeAgent.mockReset().mockRejectedValue(new Error('Agent "alpha" owns the shared auth store and cannot be deleted.'));
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));

    await waitFor(() => expect(document.body.dataset.removeError).toMatch(/owns the shared auth store/));
    expect(discardDirtyFilesFor).not.toHaveBeenCalled();
    expect(discardAllDirtyFilesByAgent.alpha).not.toHaveBeenCalled();
  });

  it('does not guard removing another agent', async () => {
    sessionContext.removeAgent.mockReset().mockResolvedValue(undefined);
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove bravo' }));

    await waitFor(() => expect(sessionContext.removeAgent).toHaveBeenCalledWith('bravo', { deleteFiles: false }));
    expect(screen.queryByText('Some files are not saved')).not.toBeInTheDocument();
  });

  it('guards root-agent creation until the user confirms the switch', async () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Root Charlie' }));

    expect(sessionContext.spawnSession).not.toHaveBeenCalled();
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));

    await waitFor(() => {
      expect(discardDirtyFilesFor).toHaveBeenCalledExactlyOnceWith('alpha');
      expect(sessionContext.spawnSession).toHaveBeenCalledWith({
        kind: 'root',
        agentName: 'Charlie',
        task: 'Investigate workspace guard',
        model: 'test-model',
        thinking: 'medium',
      });
    });
  });

  it('guards cross-agent subagent creation too', async () => {
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Spawn Bravo Subagent' }));

    expect(sessionContext.spawnSession).not.toHaveBeenCalled();
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => {
      expect(saveAllDirtyFilesByAgent.alpha).toHaveBeenCalledTimes(1);
      expect(sessionContext.spawnSession).toHaveBeenCalledWith({
        kind: 'subagent',
        parentSessionKey: 'agent:bravo:main',
        task: 'Help bravo',
        model: 'test-model',
        thinking: 'medium',
        cleanup: 'keep',
      });
    });
  });
});

function mockViewport(compact: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: compact && query === '(max-width: 900px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

/** One finger at a place, as a touch event lists it. */
function fingers(identifier: number, clientX: number, clientY: number) {
  return [{ identifier, clientX, clientY }];
}

/** A deliberate horizontal touch drag that starts inside the 24px edge strip and crosses the open threshold. */
async function swipeFromLeftEdge(target: Element, finger: number) {
  await act(async () => {
    fireEvent.touchStart(target, { changedTouches: fingers(finger, 8, 120), touches: fingers(finger, 8, 120) });
    fireEvent.touchMove(target, { changedTouches: fingers(finger, 92, 126), touches: fingers(finger, 92, 126) });
    fireEvent.touchEnd(target, { changedTouches: fingers(finger, 92, 126), touches: [] });
  });
}

/** The mocked file tree renders one of two test ids once the drawer is open, so a closed drawer shows neither. */
function expectFileBrowserDrawerClosed() {
  expect(screen.queryByTestId('file-tree-panel')).not.toBeInTheDocument();
  expect(screen.queryByTestId('file-tree-panel-disabled')).not.toBeInTheDocument();
}

describe('App kanban visibility gating', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    settingsContext.commandPaletteButtonVisible = true;
    topBarRenderSnapshots.length = 0;
    mockViewport(false);
  });

  it('passes the kanban visibility flag through to the top bar', () => {
    settingsContext.kanbanVisible = false;

    render(<App />);

    expect(screen.getByTestId('topbar-show-kanban')).toHaveTextContent('false');
    expect(topBarRenderSnapshots.at(-1)).toMatchObject({ showKanbanView: false });
  });

  it('falls back to chat when kanban is persisted but hidden', () => {
    localStorage.setItem('nerve:viewMode', 'kanban');
    settingsContext.kanbanVisible = false;

    render(<App />);

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
  });

  it('opens the command palette from the chatbox trigger in desktop layout', async () => {
    render(<App />);

    expect(screen.queryByTestId('command-palette-state')).toBeNull();

    fireEvent.click(await screen.findByTestId('chatbox-command-trigger'));

    expect(await screen.findByTestId('command-palette-state')).toHaveTextContent('open');
  });

  it('shows the chatbox command trigger in compact layout too', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(max-width: 900px)',
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    render(<App />);

    expect(screen.queryByTestId('command-palette-state')).toBeNull();

    fireEvent.click(await screen.findByTestId('chatbox-command-trigger'));

    expect(await screen.findByTestId('command-palette-state')).toHaveTextContent('open');
  });

  it('asks the tree to show a file opened from its search, and only that one', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open from the tree' }));
    expect(openFileSpy).toHaveBeenLastCalledWith('tree.md');
    expect(screen.getByTestId('file-tree-reveal')).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole('button', { name: 'Open from the search' }));
    expect(openFileSpy).toHaveBeenLastCalledWith('docs/found.md');
    expect(screen.getByTestId('file-tree-reveal')).toHaveTextContent('file docs/found.md alpha');
    // Once the tree has it, it is gone: a phone mounts the panel anew every time it opens, and would jump back.
    fireEvent.click(screen.getByRole('button', { name: 'Older reveal handled' }));
    expect(screen.getByTestId('file-tree-reveal')).not.toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal handled' }));
    expect(screen.getByTestId('file-tree-reveal')).toBeEmptyDOMElement();
  });

  it('still shows it on a phone, where opening the file closes the panel first', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(max-width: 900px)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    render(<App />);
    const swipeOpen = () => act(async () => {
      const shell = screen.getByTestId('app-shell');
      fireEvent.touchStart(shell, { changedTouches: fingers(11, 8, 120), touches: fingers(11, 8, 120) });
      fireEvent.touchMove(shell, { changedTouches: fingers(11, 92, 126), touches: fingers(11, 92, 126) });
      fireEvent.touchEnd(shell, { changedTouches: fingers(11, 92, 126), touches: [] });
    });
    await swipeOpen();
    fireEvent.click(await screen.findByRole('button', { name: 'Open from the search' }));
    expect(openFileSpy).toHaveBeenLastCalledWith('docs/found.md');
    expect(screen.queryByTestId('file-tree-reveal')).toBeNull();
    await swipeOpen();
    expect(await screen.findByTestId('file-tree-reveal')).toHaveTextContent('file docs/found.md alpha');
  });

  it('opens the compact file browser from a left-edge touch swipe', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(max-width: 900px)',
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    render(<App />);

    expect(screen.queryByTestId('file-tree-panel')).not.toBeInTheDocument();

    const swipeZone = screen.getByTestId('app-shell');
    await act(async () => {
      fireEvent.touchStart(swipeZone, { changedTouches: fingers(11, 8, 120), touches: fingers(11, 8, 120) });
      fireEvent.touchMove(swipeZone, { changedTouches: fingers(11, 92, 126), touches: fingers(11, 92, 126) });
    });

    expect(await screen.findByTestId('file-tree-panel')).toBeInTheDocument();
  });

  it('does not open the compact file browser when a left-edge touch gesture turns into a vertical move', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(max-width: 900px)',
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    render(<App />);
    await act(async () => {});

    const swipeZone = screen.getByTestId('app-shell');
    await act(async () => {
      fireEvent.touchStart(swipeZone, { changedTouches: fingers(12, 10, 100), touches: fingers(12, 10, 100) });
      fireEvent.touchMove(swipeZone, { changedTouches: fingers(12, 24, 154), touches: fingers(12, 24, 154) });
      fireEvent.touchEnd(swipeZone, { changedTouches: fingers(12, 24, 154), touches: [] });
    });

    expectFileBrowserDrawerClosed();
  });

  it('keeps a plain tap in the left-edge strip working: the control under the finger gets its click and the drawer stays closed', async () => {
    mockViewport(true);

    render(<App />);
    await act(async () => {});

    const control = await screen.findByTestId('chatbox-command-trigger');
    expect(screen.queryByTestId('command-palette-state')).toBeNull();

    await act(async () => {
      fireEvent.touchStart(control, { changedTouches: fingers(21, 8, 200), touches: fingers(21, 8, 200) });
      fireEvent.touchEnd(control, { changedTouches: fingers(21, 8, 200), touches: [] });
    });
    fireEvent.click(control);

    expect(await screen.findByTestId('command-palette-state')).toHaveTextContent('open');
    expectFileBrowserDrawerClosed();
  });

  it('does not open a file browser from an edge swipe on a non-compact layout', async () => {
    mockViewport(false);
    localStorage.setItem('nerve-file-tree-collapsed', 'true');

    render(<App />);
    await act(async () => {});

    await swipeFromLeftEdge(screen.getByTestId('app-shell'), 31);

    // On desktop the collapsed state is persisted, so opening it would flip this key.
    expect(localStorage.getItem('nerve-file-tree-collapsed')).toBe('true');
  });

  it('does not open the compact file browser while the command palette is open', async () => {
    mockViewport(true);

    render(<App />);
    await act(async () => {});

    expect(screen.queryByTestId('command-palette-state')).toBeNull();
    fireEvent.click(await screen.findByTestId('chatbox-command-trigger'));
    expect(await screen.findByTestId('command-palette-state')).toHaveTextContent('open');

    await swipeFromLeftEdge(screen.getByTestId('app-shell'), 32);

    expectFileBrowserDrawerClosed();
  });

  it('does not open the compact file browser behind the settings drawer, and swipes again once it is closed', async () => {
    mockViewport(true);

    render(<App />);
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });

    // The drawer sits inside the app shell, so its events reach the shell too.
    await swipeFromLeftEdge(dialog, 33);
    expectFileBrowserDrawerClosed();

    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument();

    await swipeFromLeftEdge(screen.getByTestId('app-shell'), 34);
    expect(await screen.findByTestId('file-tree-panel')).toBeInTheDocument();
  });

  it('passes the status bar a zero only when the active session reports one', () => {
    const original = sessionContext.sessions;
    onTestFinished(() => { sessionContext.sessions = original; });
    const { rerender } = render(<App />);
    expect(screen.getByTestId('status-bar')).not.toHaveAttribute('data-context-tokens');

    for (const totalTokens of [0, 12_000]) {
      sessionContext.sessions = original.map(s => s.key === sessionContext.currentSession ? { ...s, totalTokens } : s);
      rerender(<App />);
      expect(screen.getByTestId('status-bar')).toHaveAttribute('data-context-tokens', String(totalTokens));
    }
  });

  it('shows no host readout until the appearance toggle is on', () => {
    render(<App />);

    expect(screen.queryByRole('button', { name: 'Host readout' })).not.toBeInTheDocument();
  });

  it('opens Settings on the Host tab from the status bar readout, and plain Settings stays plain', async () => {
    settingsContext.showSystemResources = true;

    render(<App />);
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Host readout' }));
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByTestId('settings-focus')).toHaveTextContent('host:1');

    // Another click asks again, so the drawer moves back to Host after the operator left it.
    fireEvent.click(screen.getByRole('button', { name: 'Host readout' }));
    expect(screen.getByTestId('settings-focus')).toHaveTextContent('host:2');

    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    expect(screen.getByTestId('settings-focus')).toHaveTextContent('none');
  });

  it('hides the chatbox command trigger when the appearance toggle is disabled', () => {
    settingsContext.commandPaletteButtonVisible = false;

    render(<App />);

    expect(screen.queryByTestId('chatbox-command-trigger')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: /open command palette/i })).toHaveLength(0);
  });
});

describe('App keeps an open question while the line is down', () => {
  const harnessCurrentSession = sessionContext.currentSession;
  afterEach(() => {
    questionsMock.current = null;
    sessionContext.currentSession = harnessCurrentSession;
  });

  it('shows it in its chat, and keeps the row of one that was answered', async () => {
    const asked = parseQuestionRecord(lifestyleRecord())!;
    const answered = parseQuestionRecord(lifestyleRecord({ id: 'q-0' }))!;
    const live = applyRequested(applyResolved(
      applyRequested(EMPTY_QUESTIONS_STATE, answered),
      { id: answered.id, status: 'answered', answers: { use_moment: ['Evenings'] } },
      Date.now(),
    ), asked);
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = asked.sessionKey ?? '';
    questionsMock.current = { prompts: live.prompts, known: live.prompts, canResolve: true };
    const { rerender } = render(<App />);
    const chat = await screen.findByTestId('chat-room-names');
    expect(chat).toHaveAttribute('data-asks', 'true');
    expect(chat).toHaveAttribute('data-questions', asked.id);
    expect(chat).toHaveAttribute('data-answered', answered.id);

    // The line drops: the store lets go of both, and what was known stays
    questionsMock.current = { prompts: {}, known: live.prompts, canResolve: true };
    rerender(<App />);
    expect(chat).toHaveAttribute('data-asks', 'true');
    expect(chat).toHaveAttribute('data-questions', asked.id);
    expect(chat).toHaveAttribute('data-answered', answered.id);
  });
});

describe('App names the open chat', () => {
  const TELEGRAM_DM = 'agent:main:telegram:direct:100200300';
  const DISCORD_CHANNEL = 'agent:ops:discord:channel:1488657713385701408';
  const harnessSessions = sessionContext.sessions;
  const harnessAgentName = sessionContext.agentName;
  const harnessCurrentSession = sessionContext.currentSession;

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    settingsContext.commandPaletteButtonVisible = true;
    mockViewport(false);
    sessionContext.agentName = 'Jen';
    sessionContext.sessions = [
      { key: 'agent:main:main' },
      { key: TELEGRAM_DM, label: 'Ada (@ada) id:100200300', displayName: 'Ada (@ada) id:100200300' },
      { key: 'agent:main:subagent:abc', label: 'Release notes' },
      { key: 'agent:ops:main', identityName: 'Varys' },
      { key: DISCORD_CHANNEL, displayName: '#releases' },
    ] as typeof harnessSessions;
  });

  afterEach(() => {
    sessionContext.sessions = harnessSessions;
    sessionContext.agentName = harnessAgentName;
    sessionContext.currentSession = harnessCurrentSession;
  });

  async function roomNames() {
    const el = await screen.findByTestId('chat-room-names');
    return Object.fromEntries(['agent-name', 'title', 'kind', 'letters'].map((name) => [name, el.getAttribute(`data-${name}`)]));
  }

  it.each([
    ['the main chat by its agent', 'agent:main:main', { 'agent-name': 'Jen', title: 'Jen', kind: 'Main chat', letters: 'J' }],
    ['a direct chat by the one it is with', TELEGRAM_DM, { 'agent-name': 'Jen', title: 'Ada (@ada) id:100200300', kind: 'Jen', letters: 'J' }],
    ['a channel by its own name, and the agent it belongs to', DISCORD_CHANNEL, { 'agent-name': 'Varys', title: '#releases', kind: 'Varys', letters: 'V' }],
    ['the chat of a subagent by its task', 'agent:main:subagent:abc', { 'agent-name': 'Jen', title: 'Release notes', kind: 'Jen, subagent', letters: 'J' }],
  ])('names %s', async (_, sessionKey, names) => {
    sessionContext.currentSession = sessionKey;

    render(<App />);

    expect(await roomNames()).toEqual(names);
  });
});

describe('App Escape shortcut ownership', () => {
  const lastShortcuts = () => (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []) as ShortcutConfig[];
  const hasEscape = () => lastShortcuts().some((shortcut) => shortcut.key === 'Escape');

  beforeEach(() => {
    localStorage.clear();
    mockViewport(false);
    const missedCall = {
      id: 'call_AbCdEf123456',
      agentId: 'alpha',
      sessionKey: 'agent:alpha:main',
      reason: 'Deploy decision',
      urgency: 'normal',
      createdAt: Date.now() - 60_000,
      ringUntil: Date.now() - 15_000,
      state: 'missed',
      updatedAt: Date.now() - 15_000,
    };
    const base = global.fetch;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/calls') {
        return { ok: true, json: async () => ({ active: null, missed: [missedCall], unseenMissed: 1 }) } as Response;
      }
      return base(input, init);
    }) as typeof fetch;
  });

  it('leaves Escape to the missed-calls panel while it is open, then gives it back to the chat shortcuts', async () => {
    render(<App />);
    expect(hasEscape()).toBe(true);

    fireEvent.click(await screen.findByTestId('missed-calls-button'));
    expect(screen.getByTestId('missed-calls-panel')).toBeInTheDocument();
    await waitFor(() => expect(hasEscape()).toBe(false));

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('missed-calls-panel')).not.toBeInTheDocument());
    await waitFor(() => expect(hasEscape()).toBe(true));
  });
});

function ring() {
  const request = {
    id: 'call_Canvas123456', agentId: 'alpha', sessionKey: 'agent:alpha:main', reason: 'Deploy decision', urgency: 'normal',
    createdAt: Date.now(), ringUntil: Date.now() + 45_000, state: 'ringing', updatedAt: Date.now(),
  };
  act(() => (dashboardOptions.current as { onServerEvent: (event: { event: string; data: unknown }) => void })
    .onServerEvent({ event: 'call.incoming', data: { request } }));
  return request;
}

describe('App Canvas preview and an incoming call', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    previewLink.href = demoTiming.path;
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    previewLink.href = '';
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  });

  it.each([[true, 0], [false, 1]])('compact %s leaves %i previews open when a call rings', async (compact, left) => {
    mockViewport(compact);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect(screen.getAllByRole('region', { name: 'Canvas', hidden: true })).toHaveLength(1);
    ring();
    expect(await screen.findByTestId('incoming-call-sheet')).toBeInTheDocument();
    expect(screen.queryAllByRole('region', { name: 'Canvas', hidden: true })).toHaveLength(left);
  });

  it.each([[true, 0], [false, 1]])('compact %s leaves %i previews open when a note is written', async (compact, left) => {
    mockViewport(compact);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('region', { name: 'Canvas', hidden: true })).toBeInTheDocument();
    const shortcut = vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0].find((item) => item.key === 'j' && item.meta);
    act(() => shortcut?.handler());
    expect(await screen.findByRole('dialog', { name: 'New note' })).toBeInTheDocument();
    expect(screen.queryAllByRole('region', { name: 'Canvas', hidden: true })).toHaveLength(left);
  });
});

describe('App Escape and a running reply', () => {
  const escapeShortcut = () =>
    (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []).find((shortcut) => shortcut.key === 'Escape');

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
    chatRun.isGenerating = true;
    chatRun.handleAbort.mockClear();
    chatOverrides.intervention = { canStop: true };
  });

  afterEach(() => {
    chatRun.isGenerating = false;
    delete chatOverrides.intervention;
  });

  it('does not stop the reply on Escape when this connection may not stop it', () => {
    chatOverrides.intervention = { canStop: false };
    render(<App />);
    act(() => escapeShortcut()?.handler());
    expect(chatRun.handleAbort).not.toHaveBeenCalled();
  });

  it('waits for a dialog, drawer, menu or field to take Escape first', () => {
    render(<App />);
    expect(escapeShortcut()).toMatchObject({ yieldToSurfaces: true });
  });

  // The browser closes its own dialog on Escape only when no one took the key, and does not mark it.
  it.each([
    ["the browser's own dialog (the cron job form)", '<dialog open></dialog>'],
    ['a dialog that does not mark the key', '<div role="dialog" aria-modal="true"></div>'],
  ])('leaves Escape to %s, then takes it again', (_kind, html) => {
    render(<App />);
    const applies = () => escapeShortcut()?.when?.(new KeyboardEvent('keydown', { key: 'Escape' }));
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    try {
      expect(applies()).toBe(false);
    } finally {
      host.remove();
    }
    expect(applies()).toBe(true);
  });

  it('stops the reply from Chat, but not from Attention, which hides the chat', () => {
    render(<App />);
    act(() => escapeShortcut()?.handler());
    expect(chatRun.handleAbort).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    act(() => escapeShortcut()?.handler());
    expect(chatRun.handleAbort).toHaveBeenCalledTimes(1);
  });
});

describe('App find shortcut', () => {
  const findShortcut = () =>
    (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []).find((shortcut) => shortcut.key === 'f' && shortcut.meta);

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
  });

  it('opens the chat search from Chat, and leaves the browser find alone in Attention, which hides the chat', () => {
    render(<App />);
    expect(findShortcut()).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    expect(findShortcut()).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Chat chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    expect(findShortcut()).toBeDefined();
  });
});

describe('App scratchpad', () => {
  const noteShortcut = () =>
    (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []).find((shortcut) => shortcut.key === 'j' && shortcut.meta);

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
  });

  it.each(['Chat', 'Attention'])('opens and closes the note box with Cmd+J from %s', async (view) => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: `${view} chip` }));
    act(() => noteShortcut()!.handler());
    expect(await screen.findByRole('textbox', { name: 'Note' })).toBeInTheDocument();
    act(() => noteShortcut()!.handler());
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();
  });

  it('ignores Cmd+J repeat but accepts a separate press over the open note dialog', async () => {
    render(<App />);
    const press = (repeat: boolean) => {
      const shortcut = noteShortcut()!;
      if (shortcut.when?.(new KeyboardEvent('keydown', { key: 'j', metaKey: true, repeat })) !== false) {
        act(() => shortcut.handler());
      }
    };
    press(false);
    const field = await screen.findByRole('textbox', { name: 'Note' });
    press(true);
    expect(field).toHaveFocus();
    press(false);
    expect(field).not.toBeInTheDocument();
  });

  it('leaves Escape to a ringing call while the desktop Notes dock stays open', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notes' }));
    const dock = await screen.findByRole('complementary', { name: 'Notes' });
    await act(async () => {});
    ring();
    await screen.findByTestId('incoming-call-answer');
    (document.activeElement as HTMLElement | null)?.blur();
    // The first Escape silences the ringer; the second one must not reach Notes either.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByRole('complementary', { name: 'Notes' })).toBe(dock);
  });

  it.each(['capture', 'phone pad', 'closed'])('gives incoming and answered calls priority over Notes (%s)', async (surface) => {
    if (surface === 'phone pad') {
      const match = window.matchMedia;
      window.matchMedia = (query) => ({ ...match(query), matches: query === '(max-width: 639px)' });
      onTestFinished(() => { window.matchMedia = match; });
    }
    render(<App />);
    if (surface !== 'closed') {
      act(() => noteShortcut()!.handler());
      fireEvent.change(await screen.findByRole('textbox', { name: 'Note' }), { target: { value: 'Before the call' } });
      if (surface === 'phone pad') {
        fireEvent.click(screen.getByRole('button', { name: 'All notes' }));
        await screen.findByRole('dialog', { name: 'Notes' });
        fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'Invoice' } });
      }
    }
    await act(async () => {});
    const request = ring();
    const answer = await screen.findByTestId('incoming-call-answer');
    expect(screen.queryByRole('dialog', { name: /^(New note|Notes)$/ })).toBeNull();
    act(() => noteShortcut()!.handler());
    expect(screen.queryByRole('dialog', { name: /^(New note|Notes)$/ })).toBeNull();
    answer.focus();
    expect(answer).toHaveFocus();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ request: { ...request, state: 'answered' } }));
    fireEvent.click(answer);
    const end = await screen.findByRole('button', { name: 'End call' });
    act(() => noteShortcut()!.handler());
    end.focus();
    expect(end).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: /^(New note|Notes)$/ })).toBeNull();
    fireEvent.click(end);
    if (surface === 'closed') {
      expect(screen.queryByRole('dialog', { name: 'New note' })).toBeNull();
      return;
    }
    if (surface === 'phone pad') {
      expect(await screen.findByRole('searchbox', { name: 'Search notes' })).toHaveValue('Invoice');
      fireEvent.click(screen.getByRole('button', { name: 'New note' }));
    }
    expect(await screen.findByRole('textbox', { name: 'Note' })).toHaveValue('Before the call');
  });

  it('offers both its commands in the palette', async () => {
    render(<App />);
    fireEvent.click(await screen.findByTestId('chatbox-command-trigger'));
    const palette = await screen.findByTestId('command-palette-state');
    expect(palette.dataset.commandIds).toContain('new-note');
    expect(palette.dataset.commandIds).toContain('open-notes');
  });
});

describe('App agent switch shortcut', () => {
  const arrowShortcut = (key: 'ArrowUp' | 'ArrowDown') =>
    (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []).find((shortcut) => shortcut.key === key && shortcut.meta);
  const keyOn = (target: EventTarget) => {
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  };

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
    sessionContext.currentSession = 'agent:alpha:main';
    sessionContext.setCurrentSession.mockReset();
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
  });

  afterEach(() => {
    sessionContext.currentSession = 'agent:alpha:main';
  });

  it('Cmd+Down opens the next main agent, from the composer too', async () => {
    render(<App />);
    const down = arrowShortcut('ArrowDown');
    const composer = document.createElement('textarea');
    composer.setAttribute('data-chat-composer', '');
    expect(down?.when?.(keyOn(composer))).toBe(true);
    expect(down?.when?.(keyOn(document.createElement('input')))).toBe(false);

    act(() => down?.handler());
    await waitFor(() => expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main'));
  });

  it('Cmd+Up from a subagent opens its own agent', async () => {
    sessionContext.currentSession = 'agent:alpha:subagent:abc';
    render(<App />);
    act(() => arrowShortcut('ArrowUp')?.handler());
    await waitFor(() => expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:main'));
  });

  it('is off in Attention, which hides the chat, and so are its palette commands', async () => {
    render(<App />);
    fireEvent.click(await screen.findByTestId('chatbox-command-trigger'));
    await screen.findByTestId('command-palette-state');
    const paletteIds = () => screen.getByTestId('command-palette-state').getAttribute('data-command-ids') ?? '';
    expect(paletteIds()).toContain('next-agent');

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    expect(arrowShortcut('ArrowDown')).toBeUndefined();
    expect(arrowShortcut('ArrowUp')).toBeUndefined();
    expect(paletteIds()).not.toContain('next-agent');
  });
});

describe('App compact Sessions panel', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    sessionContext.setCurrentSession.mockReset();
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
  });

  it('closes the dropdown when a session is picked, and shows that session', async () => {
    mockViewport(true);
    render(<App />);
    // Both buttons of the compact bar lead to the panel, and this stand-in for the bar has both open
    fireEvent.click(await within(screen.getByTestId('topbar-sessions-panel')).findByRole('button', { name: 'Select Bravo' }));

    expect(screen.queryByTestId('topbar-sessions-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main'));
  });

  it('keeps the sessions list in the right column on a wide layout, where nothing is a dropdown', async () => {
    mockViewport(false);
    render(<App />);

    expect(await screen.findByRole('button', { name: 'Select Bravo' })).toBeInTheDocument();
    expect(screen.queryByTestId('topbar-sessions-panel')).not.toBeInTheDocument();
  });
});

describe('App pages from the top bar', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
  });
  const main = () => document.getElementById('main-content');
  const on = (...queries: string[]) => {
    mockViewport(false);
    vi.mocked(window.matchMedia).mockImplementation((query) => ({
      matches: queries.includes(query), media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);
  };

  it('puts what is under a page out of reach on a phone, and back when it closes', async () => {
    on('(max-width: 900px)', '(max-width: 639px), (max-width: 950px) and (max-height: 500px)');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open a page' }));
    expect(main()).toHaveAttribute('inert');
    fireEvent.click(screen.getByRole('button', { name: 'Close what is open' }));
    expect(main()).not.toHaveAttribute('inert');
  });

  it('leaves the view in reach where a window opens over it', async () => {
    on('(max-width: 900px)');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open a window' }));
    expect(main()).not.toHaveAttribute('inert');
  });
});

describe('whether the side panel is in view', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
  });

  it.each(['chat', 'attention', 'kanban'])('counts a panel open under the top bar as in view over the %s view', async (view) => {
    localStorage.setItem('nerve:viewMode', view);
    mockViewport(true);
    render(<App />);
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent(view);
    expect(await within(screen.getByTestId('topbar-workspace-panel')).findByTestId('panel-in-view')).toHaveTextContent('true');
  });

  it('counts the column beside the chat as in view only while the chat is', async () => {
    mockViewport(false);
    render(<App />);
    expect(await screen.findByTestId('panel-in-view')).toHaveTextContent('true');
    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(screen.getByTestId('panel-in-view')).toHaveTextContent('false');
    fireEvent.click(screen.getByRole('button', { name: 'Chat chip' }));
    expect(screen.getByTestId('panel-in-view')).toHaveTextContent('true');
  });
});

describe('a file linked in a panel under the top bar', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
  });

  it.each(['chat', 'attention'])('opens over the chat and not behind the panel, from the %s view', async (view) => {
    localStorage.setItem('nerve:viewMode', view);
    mockViewport(true);
    openFileSpy.mockReset();
    const before = global.fetch;
    onTestFinished(() => { global.fetch = before; });
    // The answer comes after the view has changed, which drops links that were asked for before it
    global.fetch = vi.fn((input: string | URL | Request) => (String(input).startsWith('/api/files/resolve?path=notes%2Fplan.md')
      ? new Promise<Response>((resolve) => { setTimeout(() => resolve({ ok: true, json: async () => ({ ok: true, path: 'notes/plan.md', type: 'file', binary: false }) } as Response), 30); })
      : Promise.resolve({ ok: true, json: async () => ({}) } as Response))) as typeof fetch;
    render(<App />);
    fireEvent.click(await within(screen.getByTestId('topbar-workspace-panel')).findByRole('button', { name: 'A file in a note' }));
    expect(screen.queryByTestId('topbar-workspace-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    await waitFor(() => expect(openFileSpy).toHaveBeenCalledWith('notes/plan.md'));
    expect(openFileSpy).toHaveBeenCalledOnce();
  });
});

describe('App Models in Settings', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
  });
  const request = () => JSON.parse(screen.getByTestId('models-view').dataset.request ?? 'null');

  it.each([
    ['the Sessions dropdown', 'topbar-sessions-panel', 'Models of Bravo', { agentId: 'bravo' }],
    ['the Workspace dropdown', 'topbar-workspace-panel', 'Model of a cron', { cronId: 'c1' }],
  ])('opens from %s and closes that, so it is not left under Settings', async (_from, panel, button, target) => {
    mockViewport(true);
    render(<App />);
    fireEvent.click(await within(screen.getByTestId(panel)).findByRole('button', { name: button }));
    expect(within(await screen.findByRole('dialog', { name: 'Settings' })).getByTestId('settings-focus')).toHaveTextContent('models:1');
    expect(await screen.findByTestId('models-view')).toBeInTheDocument();
    expect(request()).toMatchObject(target);
    expect(screen.queryByTestId(panel)).not.toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
  });

  it('opens from a link, over the view that was open', async () => {
    mockViewport(false);
    window.history.replaceState(null, '', '/?view=models');
    render(<App />);
    expect(await screen.findByTestId('models-view')).toBeInTheDocument();
    expect(request()).toBeNull();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    expect(window.location.search).toBe('');
  });

  it('keeps changes nobody saved yet when Settings closes, and asks before the page is left', async () => {
    mockViewport(false);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Models of Bravo' }));
    fireEvent.change(await screen.findByLabelText('A change'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.queryByTestId('models-view')).not.toBeInTheDocument();
    expect(screen.getByTestId('unsaved-models')).toHaveTextContent('1');
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Models of Bravo' }));
    expect(await screen.findByLabelText('A change')).toHaveValue('x');
    fireEvent.change(screen.getByLabelText('A change'), { target: { value: '' } });
    const free = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(free);
    expect(free.defaultPrevented).toBe(false);
  });
});

describe('App Desk landing', () => {
  beforeEach(() => {
    localStorage.clear();
    settingsContext.kanbanVisible = true;
    sessionContext.currentSession = 'agent:alpha:main';
    sessionContext.setCurrentSession.mockReset();
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
    mockViewport(false);
  });

  it('lands on attention on a cold load', () => {
    render(<App />);

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    expect(screen.getByTestId('attention-view')).toHaveAttribute('data-active', 'true');
    expect(screen.queryByTestId('background-counts')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-room-names')).not.toBeInTheDocument();
  });

  it.each(['history', 'sessions', 'deadline', 'Desk'])('releases background work on %s during a cold Chat opening', async reason => {
    seedChatLanding();
    sessionContext.sessionsReady = false;
    chatOverrides.historyLoaded = false;
    warmSounds.mockClear();
    renderBackgroundReader.mockClear();
    onTestFinished(() => {
      sessionContext.sessionsReady = true;
      delete chatOverrides.historyLoaded;
      vi.useRealTimers();
    });
    if (reason === 'deadline') vi.useFakeTimers();
    const view = render(<App />);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryByTestId('background-counts')).not.toBeInTheDocument();
    expect(renderBackgroundReader).not.toHaveBeenCalled();
    expect(warmSounds).not.toHaveBeenCalled();
    if (reason === 'Desk') {
      fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
      expect(await screen.findByTestId('attention-view')).toHaveAttribute('data-active', 'true');
      expect(screen.queryByTestId('background-counts')).not.toBeInTheDocument();
    } else {
      if (reason === 'deadline') {
        await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
        vi.useRealTimers();
      } else {
        if (reason === 'history') chatOverrides.historyLoaded = true;
        else sessionContext.sessionsReady = true;
        view.rerender(<App />);
      }
      expect(await screen.findByTestId('background-counts')).toBeInTheDocument();
      sessionContext.sessionsReady = false;
      chatOverrides.historyLoaded = false;
      view.rerender(<App />);
      expect(screen.getByTestId('background-counts')).toBeInTheDocument();
    }
    expect(warmSounds).toHaveBeenCalledTimes(1);
  });

  it('opens a saved chat with background counts and hands them over when Desk opens', async () => {
    seedChatLanding();
    render(<App />);
    expect(await screen.findByTestId('chat-room-names')).toBeInTheDocument();
    expect(await screen.findByTestId('background-counts')).toBeInTheDocument();
    expect(screen.queryByTestId('attention-view')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(await screen.findByTestId('attention-view')).toHaveAttribute('data-active', 'true');
    expect(screen.queryByTestId('background-counts')).not.toBeInTheDocument();
  });

  it('opens a session from the brief on the Chat tab, and back returns to the Desk', async () => {
    setActiveFileTab.mockClear();
    const { pressBack } = renderWithBack();

    fireEvent.click(screen.getByRole('button', { name: 'Open attention session' }));

    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:main');
    // An open file tab must not hide the transcript
    expect(setActiveFileTab).toHaveBeenCalledWith('chat');
    // The brief stays mounted, only hidden
    expect(screen.getByTestId('attention-view')).toHaveAttribute('data-active', 'false');

    pressBack();

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
  });

  it('offers Back to Desk beside the chat opened from there, until another one is open', async () => {
    const chatBefore = sessionContext.currentSession;
    const view = render(<App />);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Open attention session' }));
      await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
      sessionContext.currentSession = 'agent:alpha:main';
      view.rerender(<App />);
      expect(screen.getByRole('button', { name: 'Back to Desk' })).toBeInTheDocument();

      sessionContext.currentSession = 'agent:alpha:subagent:abc';
      view.rerender(<App />);
      expect(screen.queryByRole('button', { name: 'Back to Desk' })).not.toBeInTheDocument();

      // Picked by hand later, it was not opened from the Desk
      sessionContext.currentSession = 'agent:alpha:main';
      view.rerender(<App />);
      expect(screen.queryByRole('button', { name: 'Back to Desk' })).not.toBeInTheDocument();
    } finally {
      sessionContext.currentSession = chatBefore;
    }
  });

  it('goes back to the Desk from the chat that was opened there', async () => {
    const chatBefore = sessionContext.currentSession;
    const view = render(<App />);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Open attention session' }));
      await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
      sessionContext.currentSession = 'agent:alpha:main';
      view.rerender(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Back to Desk' }));
      expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
      expect(screen.queryByRole('button', { name: 'Back to Desk' })).not.toBeInTheDocument();
    } finally {
      sessionContext.currentSession = chatBefore;
    }
  });

  it('shows the view chips when a session opens from the brief on a phone with a hidden top bar', async () => {
    mockViewport(true);
    render(<App />);
    expect(screen.getByTestId('topbar-view-mode')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chat chip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide header controls' }));
    expect(screen.queryByTestId('topbar-view-mode')).not.toBeInTheDocument();

    // The Desk stays mounted under Chat. Opening one of its sessions starts the trip
    // back, and the chips above the chat are now the only on-screen way to take it.
    fireEvent.click(screen.getByRole('button', { name: 'Open attention session' }));

    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
  });

  it('picking a session from the command palette while on the brief shows it in Chat, with no trip back to the Desk', async () => {
    setActiveFileTab.mockClear();
    const { pressBack } = renderWithBack();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');

    act(() => paletteSessionSelect.current?.('agent:alpha:subagent:abc'));

    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:subagent:abc');
    expect(setActiveFileTab).toHaveBeenCalledWith('chat');

    // Not opened from a brief item, so back does not return to the Desk
    pressBack();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
  });

  it('picking a session from the command palette while in Tasks shows it in Chat', async () => {
    localStorage.setItem('nerve:viewMode', 'kanban');
    localStorage.setItem('nerve:attention:introduced', '1');
    setActiveFileTab.mockClear();
    render(<App />);
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');

    act(() => paletteSessionSelect.current?.('agent:alpha:subagent:abc'));

    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:subagent:abc');
    expect(setActiveFileTab).toHaveBeenCalledWith('chat');
  });

  it('stays on the brief when the unsaved-workspace dialog is cancelled, and leaves it once confirmed', async () => {
    dirtyStateByAgent.alpha = true;
    saveAllDirtyFilesByAgent.alpha.mockResolvedValue({ ok: true });
    setActiveFileTab.mockClear();
    const view = render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Open attention other agent' }));
    expect(screen.getByText('Some files are not saved')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Some files are not saved')).not.toBeInTheDocument());

    expect(sessionContext.setCurrentSession).not.toHaveBeenCalled();
    expect(setActiveFileTab).not.toHaveBeenCalled();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');

    fireEvent.click(screen.getByRole('button', { name: 'Open attention other agent' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main');
    expect(setActiveFileTab).not.toHaveBeenCalled();
    sessionContext.currentSession = 'agent:bravo:main';
    view.rerender(<App />);
    expect(setActiveFileTab).toHaveBeenCalledExactlyOnceWith('chat');
  });

  it('opens a proposal in the board, and choosing a view chip ends the trip from the brief', () => {
    const { pressBack } = renderWithBack();

    fireEvent.click(screen.getByRole('button', { name: 'Open attention proposal' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');

    fireEvent.click(screen.getByRole('button', { name: 'Chat chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');

    // A chosen view ends the trip, so back does not return to the Desk
    pressBack();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
  });

  it('does nothing for a proposal while kanban is hidden', () => {
    settingsContext.kanbanVisible = false;
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Open attention proposal' }));

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
  });
});

describe('App entry links', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    sessionContext.currentSession = 'agent:alpha:main';
    sessionContext.setCurrentSession.mockReset();
    // Hidden Tasks is the hard case: an explicit task/proposal link must still show
    // the board it names.
    settingsContext.kanbanVisible = false;
    mockViewport(false);
  });

  afterEach(() => {
    settingsContext.kanbanVisible = true;
    window.history.replaceState(null, '', '/');
  });

  it('lands directly in Chat on a first visit to /chat without mounting Desk', async () => {
    localStorage.clear();
    window.history.replaceState(null, '', '/chat');
    render(<StrictMode><App /></StrictMode>);

    expect(await screen.findByTestId('chat-room-names')).toBeInTheDocument();
    expect(screen.queryByTestId('attention-view')).not.toBeInTheDocument();
    expect(localStorage.getItem('nerve:viewMode')).toBe('chat');
    expect(window.location.pathname).toBe('/');
  });

  it('opens a Desk link without mounting the saved Chat', async () => {
    window.history.replaceState(null, '', '/?view=desk');
    render(<App />);

    expect(await screen.findByTestId('attention-view')).toHaveAttribute('data-active', 'true');
    expect(screen.queryByTestId('chat-room-names')).not.toBeInTheDocument();
    expect(localStorage.getItem('nerve:viewMode')).toBe('attention');
    expect(window.location.search).toBe('');
  });

  it('reveals a linked task run over an editor even with the Tasks chip hidden', async () => {
    window.history.replaceState(null, '', '/task/kb-123');
    render(<App />);
    const run = await screen.findByRole('button', { name: 'Open run chat' });
    setActiveFileTab.mockClear();
    fireEvent.click(run);
    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    expect(setActiveFileTab).toHaveBeenCalledWith('chat');
    expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:alpha:subagent:run');
  });

  it("offers the way back to the task above its run's chat", async () => {
    settingsContext.kanbanVisible = true;
    window.history.replaceState(null, '', '/task/kb-123');
    const view = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open run chat' }));
    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    const chatBefore = sessionContext.currentSession;
    sessionContext.currentSession = 'agent:alpha:subagent:run';
    try {
      view.rerender(<App />);
      fireEvent.click(await screen.findByRole('button', { name: /back to task/i }));
      expect(await screen.findByTestId('kanban-panel')).toHaveAttribute('data-initial-task-id', 'kb-123');
      expect(screen.queryByRole('button', { name: /back to task/i })).not.toBeInTheDocument();
    } finally {
      sessionContext.currentSession = chatBefore;
    }
  });

  it('cold-starts a task link into the board and selects the task when no view is named', async () => {
    window.history.replaceState(null, '', '/task/kb-123');

    render(<App />);

    expect(await screen.findByTestId('kanban-panel')).toHaveAttribute('data-initial-task-id', 'kb-123');
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
    // The Tasks chip stays hidden (the operator's preference), but the linked board is open.
    expect(screen.getByTestId('topbar-show-kanban')).toHaveTextContent('false');
    // The entry link was taken out of the address bar.
    expect(window.location.pathname).toBe('/');
  });

  it('cold-starts a proposal link into the board inbox when no view is named', async () => {
    window.history.replaceState(null, '', '/?proposal=p-9');

    render(<App />);

    expect(await screen.findByTestId('kanban-panel')).toHaveAttribute('data-initial-proposal-id', 'p-9');
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
    expect(window.location.search).toBe('');
  });

  it('cold-starts an explicit Tasks view link into the hidden board', async () => {
    window.history.replaceState(null, '', '/?view=tasks');

    render(<App />);

    expect(await screen.findByTestId('kanban-panel')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
    expect(screen.getByTestId('topbar-show-kanban')).toHaveTextContent('false');
    expect(window.location.search).toBe('');
  });

  it('cold-starts the /tasks path route into the hidden board', async () => {
    window.history.replaceState(null, '', '/tasks');

    render(<App />);

    expect(await screen.findByTestId('kanban-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-room-names')).not.toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
    expect(screen.getByTestId('topbar-show-kanban')).toHaveTextContent('false');
    expect(window.location.pathname).toBe('/');
  });

  it('closes the proposal inbox on one Back and keeps the board', async () => {
    window.history.replaceState(null, '', '/?proposal=p-9');
    const { navigator, pressBack } = createTestBackNavigator();

    render(
      <BackNavigationContext.Provider value={navigator}>
        <App />
      </BackNavigationContext.Provider>,
    );

    // The KanbanPanel mock renders the real KanbanHeader for a proposal link, so the
    // inbox really opens and really registers its back handler.
    expect(await screen.findByText('Linked proposal')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');

    pressBack();

    expect(screen.queryByText('Linked proposal')).not.toBeInTheDocument();
    expect(screen.getByTestId('kanban-panel')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
  });

  it('keeps a task link under StrictMode, whose effect replay sees the cleaned URL', async () => {
    window.history.replaceState(null, '', '/task/kb-123');

    render(<StrictMode><App /></StrictMode>);

    expect(await screen.findByTestId('kanban-panel')).toHaveAttribute('data-initial-task-id', 'kb-123');
    expect(window.location.pathname).toBe('/');
  });

  it('takes the link out of its history entry before a back guard is pushed above it', async () => {
    // A saved Attention view registers a back handler as soon as App mounts.
    localStorage.setItem('nerve:viewMode', 'attention');
    window.history.replaceState(null, '', '/task/kb-123');
    const isGuard = (state: unknown) => typeof state === 'object' && state !== null && '__nerveBackGuard' in state;

    // The navigator is attached before App mounts, as it is behind the auth gate.
    const Harness = ({ showApp }: { showApp: boolean }) => (
      <BackNavigationProvider>{showApp ? <App /> : null}</BackNavigationProvider>
    );
    const { rerender } = render(<Harness showApp={false} />);
    rerender(<Harness showApp />);

    expect(await screen.findByTestId('kanban-panel')).toHaveAttribute('data-initial-task-id', 'kb-123');
    expect(window.location.pathname).toBe('/');
    // The board's back handler holds a guard entry above the entry the link arrived on.
    expect(isGuard(window.history.state)).toBe(true);

    // Back pops the guard. The entry below must not still carry the link, or back
    // would show it again and a reload there would replay it.
    await act(async () => {
      const popped = new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true });
      });
      window.history.back();
      await popped;
    });
    expect(window.location.pathname).toBe('/');

    // The board went back to Chat and the navigator dropped its guard again.
    await waitFor(() => expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat'));
    await waitFor(() => expect(isGuard(window.history.state)).toBe(false));
    expect(window.location.pathname).toBe('/');
  });

  it('keeps a session link pending until the gateway answers a session list', async () => {
    window.history.replaceState(null, '', '/?session=agent%3Abravo%3Amain&view=desk');
    const sessions = sessionContext.sessions;
    // A refresh the gateway did not answer: loading is over, the list is empty.
    sessionContext.sessions = [];
    sessionContext.sessionsLoading = false;
    sessionContext.sessionsReady = false;
    try {
      const { rerender } = render(<App />);

      expect(window.location.search).toBe('');
      expect(screen.queryByTestId('attention-view')).not.toBeInTheDocument();
      expect(sessionContext.setCurrentSession).not.toHaveBeenCalledWith('agent:bravo:main');

      // A later poll lands the list, and the link still applies.
      sessionContext.sessions = sessions;
      sessionContext.sessionsReady = true;
      rerender(<App />);

      await waitFor(() => expect(sessionContext.setCurrentSession).toHaveBeenCalledWith('agent:bravo:main'));
      expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    } finally {
      sessionContext.sessions = sessions;
      sessionContext.sessionsReady = true;
    }
  });
});

/** Per-test values merged over the mocked chat context, such as a reply in progress. */
const chatOverrides = vi.hoisted(() => ({}) as {
  isGenerating?: boolean;
  handleAbort?: () => void;
  historyLoaded?: boolean;
  intervention?: { canStop: boolean };
});

describe('App Ctrl+C while a reply streams', () => {
  const lastShortcuts = () => (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []) as ShortcutConfig[];
  const ctrlC = () => lastShortcuts().find((shortcut) => shortcut.key === 'c' && shortcut.ctrl);
  const setPlatform = (platform: string) => {
    Object.defineProperty(window.navigator, 'platform', { configurable: true, value: platform });
  };

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    mockViewport(false);
    chatOverrides.isGenerating = true;
    chatOverrides.handleAbort = vi.fn();
    chatOverrides.intervention = { canStop: true };
  });

  afterEach(() => {
    delete chatOverrides.isGenerating;
    delete chatOverrides.handleAbort;
    delete chatOverrides.intervention;
    // Drop the own property so the environment's platform getter shows again.
    delete (window.navigator as { platform?: string }).platform;
  });

  it.each(['Win32', 'Linux x86_64'])('leaves Ctrl+C to copy on %s and keeps the reply running', (platform) => {
    setPlatform(platform);
    render(<App />);

    const shortcut = ctrlC();
    expect(shortcut?.preventDefault).toBe(false);
    act(() => shortcut?.handler());

    expect(chatOverrides.handleAbort).not.toHaveBeenCalled();
  });

  it('stops the reply on a Mac, where copy is Cmd+C', () => {
    setPlatform('MacIntel');
    render(<App />);

    act(() => ctrlC()?.handler());

    expect(chatOverrides.handleAbort).toHaveBeenCalledTimes(1);
  });

  it('leaves the reply running on a Mac when this connection may not stop it', () => {
    setPlatform('MacIntel');
    chatOverrides.intervention = { canStop: false };
    render(<App />);

    act(() => ctrlC()?.handler());

    expect(chatOverrides.handleAbort).not.toHaveBeenCalled();
  });

  it('leaves a hidden chat run alone when Ctrl+C is pressed in Attention', () => {
    setPlatform('MacIntel');
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    act(() => ctrlC()?.handler());

    expect(chatOverrides.handleAbort).not.toHaveBeenCalled();
  });

  it('ignores Ctrl+C on a Mac while a modal dialog is open', () => {
    setPlatform('MacIntel');
    render(<App />);
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      act(() => ctrlC()?.handler());
      expect(chatOverrides.handleAbort).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }
  });
});

/** A synchronous in-memory history behind a real back navigator, for back-press tests. */
function createTestBackNavigator() {
  const entries: unknown[] = [null];
  let index = 0;
  const listeners = new Set<() => void>();
  const win: BackNavigationWindow = {
    history: {
      get state() {
        return entries[index] ?? null;
      },
      pushState(data: unknown) {
        entries.splice(index + 1);
        entries.push(data);
        index += 1;
      },
      replaceState(data: unknown) {
        entries[index] = data;
      },
      back() {
        if (index === 0) return;
        index -= 1;
        for (const listener of listeners) listener();
      },
    },
    addEventListener(type, listener) {
      if (type === 'popstate') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') listeners.delete(listener);
    },
  };
  const navigator = createBackNavigator(win);
  navigator.attach();
  return {
    navigator,
    pressBack: () => act(() => {
      win.history.back();
    }),
  };
}

/** Render App behind a real back navigator, for a test that presses hardware back. */
function renderWithBack() {
  const back = createTestBackNavigator();
  render(
    <BackNavigationContext.Provider value={back.navigator}>
      <App />
    </BackNavigationContext.Provider>,
  );
  return back;
}

describe('App hardware back', () => {
  const lastShortcuts = () => (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []) as ShortcutConfig[];

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
  });

  it('returns a full-area view to Chat before closing a search hidden behind it', () => {
    const { navigator, pressBack } = createTestBackNavigator();
    render(
      <BackNavigationContext.Provider value={navigator}>
        <App />
      </BackNavigationContext.Provider>,
    );
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    const idle = navigator.handlerCount();

    act(() => lastShortcuts().find((shortcut) => shortcut.key === 'f')?.handler());
    expect(navigator.handlerCount()).toBe(idle + 1);

    // Search stays open in the hidden Chat pane while Attention shows.
    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    // Only the view's handler: the hidden search does not take back.
    expect(navigator.handlerCount()).toBe(idle + 1);

    pressBack();
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');

    // Search shows again with Chat, so the next back closes it.
    expect(navigator.handlerCount()).toBe(idle + 1);
    pressBack();
    expect(navigator.handlerCount()).toBe(idle);
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
  });
});

describe('App connectivity banners', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(true);
  });

  it('keeps the floating offline banner while unbooted, and suppresses it once Desk is visible', async () => {
    localStorage.setItem('nerve:viewMode', 'attention');
    onlineStatus.value = false;
    render(<App />);

    // Before boot completes, Desk is still behind the boot overlay, so keep the shell offline banner visible.
    expect(screen.getByText(/Offline\. The gateway is unreachable/)).toBeInTheDocument();

    // Once booted, Desk renders its own quiet offline line so the shell banner steps aside.
    await waitFor(() => {
      expect(screen.queryByText(/Offline\. The gateway is unreachable/)).toBeNull();
    });
  });

  it('floats the offline notice over the chat, so nothing in the frame moves', async () => {
    onlineStatus.value = false;
    render(<App />);

    const place = () => screen.getByText(/Offline\. The gateway is unreachable/).closest('.frame-message-place');
    // Before the first connect the columns are still dark, so it says it over the boot mark
    expect(place()).toHaveAttribute('data-place', 'window');
    await waitFor(() => expect(place()).toHaveAttribute('data-place', 'column'));
  });
});

describe('App shell UX & polish regressions', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    settingsContext.performanceMode = false;
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
    setActiveFileTab.mockClear();
    mockViewport(false);
  });

  afterEach(() => {
    settingsContext.performanceMode = false;
    dirtyStateByAgent.alpha = false;
    dirtyStateByAgent.bravo = false;
  });

  it('wraps KanbanPanel in PanelErrorBoundary named Tasks', async () => {
    localStorage.setItem('nerve:viewMode', 'kanban');
    render(<App />);

    const kanban = await screen.findByTestId('kanban-panel');
    expect(kanban.closest('[data-panel-error-boundary="Tasks"]')).not.toBeNull();
  });

  it('pauses TabbedContentArea/MediaViewer visibility when switching from Chat to Desk', async () => {
    render(<App />);

    const tabbed = await screen.findByTestId('tabbed-content-area');
    expect(tabbed).toHaveAttribute('data-visible', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(tabbed).toHaveAttribute('data-visible', 'false');
  });

  it('points the skip link to #main-content on the active main landmark', () => {
    render(<App />);

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink).toHaveAttribute('href', '#main-content');
    expect(document.getElementById('main-content')?.tagName).toBe('MAIN');
  });

  it('guards global Cmd+K, Cmd+B, and Cmd+F shortcuts when a modal dialog or alertdialog is open', () => {
    const shortcutMock = vi.mocked(useKeyboardShortcuts);
    shortcutMock.mockClear();
    render(<App />);

    const shortcuts = shortcutMock.mock.calls.at(-1)?.[0] as ShortcutConfig[];
    const cmdK = shortcuts.find((s) => s.key === 'k' && s.meta);
    const cmdB = shortcuts.find((s) => s.key === 'b' && s.meta);
    const cmdF = shortcuts.find((s) => s.key === 'f' && s.meta);

    const dummyEvent = new KeyboardEvent('keydown', { key: 'k', metaKey: true });
    expect(cmdK?.when?.(dummyEvent)).toBe(true);
    expect(cmdB?.when?.(dummyEvent)).toBe(true);
    expect(cmdF?.when?.(dummyEvent)).toBe(true);

    const modal = document.createElement('div');
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      expect(cmdK?.when?.(dummyEvent)).toBe(false);
      expect(cmdB?.when?.(dummyEvent)).toBe(false);
      expect(cmdF?.when?.(dummyEvent)).toBe(false);
    } finally {
      modal.remove();
    }
  });

  it('skips document.startViewTransition when performanceMode is enabled', () => {
    settingsContext.performanceMode = true;
    const startViewTransition = vi.fn((cb: () => void) => { cb(); });
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      value: startViewTransition,
    });
    try {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
      expect(startViewTransition).not.toHaveBeenCalled();
    } finally {
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
  });

  it('routes Search messages to Chat view/tab and Connection settings to the advanced Settings tab', async () => {
    localStorage.setItem('nerve:viewMode', 'attention');
    render(<App />);

    act(() => {
      (capturedCommandActions.current?.onSearch as (() => void))?.();
    });
    expect(setActiveFileTab).toHaveBeenCalledWith('chat');
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');

    act(() => {
      (capturedCommandActions.current?.onSettings as (() => void))?.();
    });
    const focusReadout = await screen.findByTestId('settings-focus');
    expect(focusReadout).toHaveTextContent(/^advanced:/);
  });

  it('Create task from the palette opens Tasks and keeps the create request until the board has mounted', async () => {
    render(<App />);
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    expect(screen.queryByTestId('kanban-panel')).toBeNull();
    const createTask = () => (capturedCommandActions.current?.onCreateTask as (() => void))?.();

    act(() => { createTask(); });
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('kanban');
    // The board loads lazily after the switch; the request is still there when it arrives.
    const panel = await screen.findByTestId('kanban-panel');
    const first = panel.getAttribute('data-create-task-request');
    expect(first).toMatch(/^\d+$/);

    // Once the board has opened its dialog the request clears, and the next Create task sends a new one.
    fireEvent.click(screen.getByRole('button', { name: 'Consume create request' }));
    expect(screen.getByTestId('kanban-panel')).toHaveAttribute('data-create-task-request', '');
    act(() => { createTask(); });
    const second = screen.getByTestId('kanban-panel').getAttribute('data-create-task-request');
    expect(second).toMatch(/^\d+$/);
    expect(second).not.toBe(first);
  });

  it('settles an earlier pending workspace switch promise when a second switch arrives concurrently', async () => {
    dirtyStateByAgent.alpha = true;
    render(<App />);

    act(() => {
      paletteSessionSelect.current?.('agent:bravo:main');
    });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    act(() => {
      paletteSessionSelect.current?.('agent:bravo:main');
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('App connection screens', () => {
  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    mockViewport(true);
  });

  afterEach(() => {
    connection.state = 'connected';
    connection.reconnectAttempt = 0;
    connection.dialogOpen = false;
    connection.restartNotice = null;
    connection.retryNow.mockClear();
    connection.restartOptions = undefined;
  });

  it('shows the boot mark, not the connect form, while the automatic connect is running', () => {
    connection.state = 'connecting';
    render(<App />);

    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(screen.queryByTestId('connect-dialog')).toBeNull();
  });

  it('swaps the boot mark for the connect form once the form has something to ask', async () => {
    connection.state = 'disconnected';
    connection.dialogOpen = true;
    render(<App />);

    expect(await screen.findByTestId('connect-dialog')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('takes the boot mark away once connected, and does not bring it back when the socket drops', async () => {
    connection.state = 'connecting';
    const { rerender } = render(<App />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();

    connection.state = 'connected';
    rerender(<App />);
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull());

    connection.state = 'disconnected';
    rerender(<App />);
    expect(screen.queryByLabelText('Loading')).toBeNull();
    expect(screen.queryByTestId('connect-dialog')).toBeNull();
  });

  it('keeps the connect form away while the socket reconnects after a drop', () => {
    connection.state = 'reconnecting';
    connection.dialogOpen = true;
    render(<App />);

    expect(screen.queryByTestId('connect-dialog')).toBeNull();
  });

  it('asks the socket to reconnect at once when a gateway restart succeeds', () => {
    render(<App />);

    connection.restartOptions?.onRestarted?.();

    expect(connection.retryNow).toHaveBeenCalledTimes(1);
  });

  it('shows Signal lost while the socket reconnects', () => {
    connection.state = 'reconnecting';
    connection.reconnectAttempt = 4;
    render(<App />);

    expect(screen.getByText('Signal lost. Reconnecting, attempt 4.')).toBeInTheDocument();
  });

  it('gives the slot to the restart notice, so Signal lost does not stack under "Gateway restarted successfully"', () => {
    connection.state = 'reconnecting';
    connection.reconnectAttempt = 4;
    connection.restartNotice = { ok: true, message: 'Gateway restarted successfully' };
    render(<App />);

    expect(screen.getByText('Gateway restarted successfully')).toBeInTheDocument();
    expect(screen.queryByText(/Signal lost/)).toBeNull();
  });

  it('gives the slot to a failed restart notice too', () => {
    connection.state = 'reconnecting';
    connection.restartNotice = { ok: false, message: 'Gateway restart failed' };
    render(<App />);

    expect(screen.getByText('Gateway restart failed')).toBeInTheDocument();
    expect(screen.queryByText(/Signal lost/)).toBeNull();
  });
});

describe('App status bar on the Desk', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('nerve:attention:introduced', '1');
    localStorage.setItem('nerve:viewMode', 'attention');
    settingsContext.kanbanVisible = true;
  });

  it('a phone shows no status bar while the Desk is open, and shows it again in Chat', async () => {
    mockViewport(true);
    render(<App />);

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    expect(screen.queryByTestId('statusbar-slot')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Chat chip' }));
    expect(await screen.findByTestId('statusbar-slot')).toBeInTheDocument();
  });

  it('the desktop keeps its status bar on the Desk', () => {
    mockViewport(false);
    render(<App />);

    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('attention');
    expect(screen.getByTestId('statusbar-slot')).toBeInTheDocument();
  });
});

describe('App 1.7.0 shell hardening', () => {
  const lastShortcuts = () => (vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] ?? []) as ShortcutConfig[];

  beforeEach(() => {
    localStorage.clear();
    seedChatLanding();
    settingsContext.kanbanVisible = true;
    mockViewport(false);
    openFileSpy.mockReset();
    publishGatewayMethods(null);
  });

  afterEach(() => {
    publishGatewayMethods(null);
    global.fetch = originalFetch;
  });

  it('scopes Cmd+B to Chat view so hidden views do not toggle the file browser', () => {
    render(<App />);
    expect(lastShortcuts().some((shortcut) => shortcut.key === 'b' && shortcut.meta)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(lastShortcuts().some((shortcut) => shortcut.key === 'b' && shortcut.meta)).toBe(false);
  });

  it('cancels stale openWorkspacePath resolves', async () => {
    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    let callIndex = 0;
    global.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/files/resolve')) {
        callIndex += 1;
        if (callIndex === 1) {
          return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        }
        return new Promise<Response>((resolve) => { resolveSecond = resolve; });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
    }) as typeof fetch;

    render(<App />);
    const linkButton = screen.getByRole('button', { name: 'Follow file link' });

    fireEvent.click(linkButton);
    fireEvent.click(linkButton);

    await act(async () => {
      resolveSecond({
        ok: true,
        json: async () => ({ ok: true, path: 'second.md', type: 'file', binary: false }),
      } as Response);
      await Promise.resolve();
    });
    expect(openFileSpy).toHaveBeenCalledWith('second.md');

    await act(async () => {
      resolveFirst({
        ok: true,
        json: async () => ({ ok: true, path: 'first.md', type: 'file', binary: false }),
      } as Response);
      await Promise.resolve();
    });
    expect(openFileSpy).toHaveBeenCalledTimes(1);
    expect(openFileSpy).not.toHaveBeenCalledWith('first.md');
  });

  it('omits Create session and Reset session from the Command Palette when the gateway lacks their methods', async () => {
    publishGatewayMethods(new Set(['sessions.list', 'chat.history']));
    render(<App />);

    const paletteShortcut = lastShortcuts().find((shortcut) => shortcut.key === 'k' && shortcut.meta);
    act(() => paletteShortcut?.handler());

    const palette = await screen.findByTestId('command-palette-state');
    const ids = (palette.getAttribute('data-command-ids') ?? '').split(' ');
    expect(ids).not.toContain('new-session');
    expect(ids).not.toContain('reset');

    act(() => {
      publishGatewayMethods(new Set(['sessions.list', 'chat.history', 'agents.create', 'sessions.reset']));
    });

    await waitFor(() => {
      const updatedIds = (screen.getByTestId('command-palette-state').getAttribute('data-command-ids') ?? '').split(' ');
      expect(updatedIds).toContain('new-session');
      expect(updatedIds).toContain('reset');
    });
  });
});

describe('App frame', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSidePanelState();
    seedChatLanding();
    mockViewport(false);
  });
  afterEach(() => {
    localStorage.clear();
    resetSidePanelState();
  });

  /** A window `width` wide, for every media query about its width. */
  function windowOf(width: number) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? -1),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
  }
  const filesColumn = () => document.querySelector('.files-column');
  const sidePanelNow = () => renderHook(() => useSidePanelState()).result.current;

  it('puts Files away beside an open panel, and Ctrl+B brings them back', async () => {
    windowOf(1440);
    render(<App />);
    await act(async () => {});
    expect(filesColumn()).not.toHaveAttribute('data-away');
    expect(screen.getByRole('main')).toHaveAttribute('data-files-beside');

    const { openTab } = sidePanelNow();
    act(() => openTab('crons'));
    expect(filesColumn()).toHaveAttribute('data-away');
    expect(screen.getByRole('main')).not.toHaveAttribute('data-files-beside');

    const shortcuts = vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] as ShortcutConfig[];
    act(() => shortcuts.find((shortcut) => shortcut.key === 'b' && shortcut.meta)?.handler());
    expect(filesColumn()).not.toHaveAttribute('data-away');
    // The choice for a wide window is untouched
    expect(localStorage.getItem('nerve-file-tree-collapsed')).toBeNull();
  });

  it('leaves the hidden chat alone while the panel has the whole window', async () => {
    windowOf(1920);
    chatRun.isGenerating = true;
    chatRun.handleAbort.mockClear();
    const keys = () => vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] as ShortcutConfig[];
    const { openTab, setWhole } = sidePanelNow();
    try {
      render(<App />);
      await act(async () => {});
      expect(keys().some(({ key }) => key === 'f')).toBe(true);
      act(() => {
        openTab('memory');
        setWhole(true);
      });
      expect(keys().some(({ key }) => key === 'f' || key === 'b')).toBe(false);
      act(() => keys().find(({ key }) => key === 'Escape')?.handler());
      expect(chatRun.handleAbort).not.toHaveBeenCalled();
    } finally {
      chatRun.isGenerating = false;
    }
  });

  it('closes Files with Escape where they lie over the chat, before a reply is stopped', async () => {
    windowOf(1000);
    chatRun.isGenerating = true;
    chatRun.handleAbort.mockClear();
    const press = (key: string) => {
      const shortcuts = vi.mocked(useKeyboardShortcuts).mock.calls.at(-1)?.[0] as ShortcutConfig[];
      act(() => shortcuts.find((shortcut) => shortcut.key === key)?.handler());
    };
    try {
      render(<App />);
      await act(async () => {});
      press('b');
      expect(filesColumn()).toHaveAttribute('data-over');
      expect(filesColumn()).not.toHaveAttribute('data-away');
      press('Escape');
      expect(filesColumn()).toHaveAttribute('data-away');
      expect(chatRun.handleAbort).not.toHaveBeenCalled();
    } finally {
      chatRun.isGenerating = false;
    }
  });

  it('takes the chat and Files out of sight while the panel has the whole window', async () => {
    windowOf(1920);
    render(<App />);
    await act(async () => {});
    const { openTab, setWhole } = sidePanelNow();
    act(() => {
      openTab('memory');
      setWhole(true);
    });
    expect(filesColumn()).toHaveAttribute('hidden');
  });

  it('shows only the failed chats from a count, everything on the second press, and keeps them when it leads back from another view', async () => {
    render(<App />);
    await act(async () => {});
    const count = screen.getByTestId('show-failed');

    fireEvent.click(count);
    expect(count).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(count);
    expect(count).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(count);
    fireEvent.click(screen.getByRole('button', { name: 'Attention chip' }));
    expect(count).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(count);
    expect(screen.getByTestId('topbar-view-mode')).toHaveTextContent('chat');
    expect(count).toHaveAttribute('aria-pressed', 'true');
  });
});
