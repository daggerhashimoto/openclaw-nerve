/**
 * The side panel: Agents, Memory, Crons, Tasks and Config behind five tabs.
 *
 * It owns the header, the width of its content, the foot where a message stands, and what every tab
 * needs to know (panel/panelContext.ts). A tab is loaded when it is opened first and stays mounted
 * from then on, so nothing typed in it is lost; while it is hidden it asks the server for nothing.
 */

import './workspace.css';
import './panel/panel.css';
import { useState, useCallback, useMemo, lazy, Suspense, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { PanelErrorBoundary } from '@/components/PanelErrorBoundary';
import { Toast } from '@/components/ui/Toast';
import { ToolButton } from '@/components/ui/ToolButton';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useToast } from '@/hooks/useToast';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { countsInWords } from '@/lib/text/lists';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { sessionsAwaitingAnswer } from '@/features/questions/questionModel';
import { PanelLead } from './panel/PanelParts';
import { PanelContext, ShownContext, usePanel, usePanelLoad, type PanelRequest, type PanelValue } from './panel/panelContext';
import { PANEL_WORDS, type PanelSource } from './panel/panelLoad';
import { failingCrons, publishSignals, tasksThatNeedYou, usePanelSignals } from './panel/signals';
import { useKept } from './panel/useKept';
import { useLostConnection } from './panel/useLostConnection';
import { useSidePanelState, type PanelTab } from './sidePanelState';
import { tabId, tabPanelId } from './tabIds';
import { WorkspaceTabs, type TabLamps } from './WorkspaceTabs';
import { CronsTab, ConfigTab, SkillsTab } from './tabs';
import {
  CONFIG_SELECT_MENU_CLASS,
  CONFIG_SELECT_TRIGGER_CLASS,
  SKILLS_VIEW_OPTION,
  configFileOptions,
  rememberSelectedConfigFile,
} from './tabs/configFiles';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { useCrons } from './hooks/useCrons';
import { getWorkspaceStorageKey } from './workspaceScope';
import { useSettings } from '@/contexts/SettingsContext';
import type { Memory } from '@/types';
import type { FileTreeChangeEvent } from '@/features/file-browser';

const loadMemoryList = () => import('@/features/dashboard/MemoryList');
const loadKanbanQuickView = () => import('@/features/kanban/KanbanQuickView');
const MemoryList = lazy(() => loadMemoryList().then(m => ({ default: m.MemoryList })));
const KanbanQuickView = lazy(() => loadKanbanQuickView().then(m => ({ default: m.KanbanQuickView })));
/** How long after the panel shows the code of the other tabs is fetched, so they open without a connection too. */
const FETCH_TABS_AFTER_MS = 4000;

const CONFIG_VIEW_KEY = 'nerve-config-view';

type ConfigView = 'files' | 'skills';

const CONFIG_PICKER_OPTIONS = [...configFileOptions(), SKILLS_VIEW_OPTION];

function getInitialConfigView(agentId: string): ConfigView {
  try {
    if (localStorage.getItem(CONFIG_VIEW_KEY) === 'skills') {
      return 'skills';
    }

    const stored = localStorage.getItem(getWorkspaceStorageKey('config-view', agentId));
    if (stored === 'files') {
      return 'files';
    }
  } catch {
    // ignore storage errors
  }

  return 'files';
}

function persistConfigView(view: ConfigView, agentId: string) {
  try {
    if (view === 'skills') {
      localStorage.setItem(CONFIG_VIEW_KEY, 'skills');
      return;
    }

    localStorage.removeItem(CONFIG_VIEW_KEY);
    localStorage.setItem(getWorkspaceStorageKey('config-view', agentId), 'files');
  } catch {
    // ignore storage errors
  }
}

interface ConfigWithSkillsProps {
  agentId: string;
  fileChanges?: FileTreeChangeEvent[];
}

/**
 * Combined Config tab. One picker on the header row names what the panel shows: one of the
 * workspace files, or the installed skills. ConfigTab owns the picker while a file is open
 * (it guards unsaved edits); the Skills view carries the same picker so the control never moves.
 */
function ConfigWithSkills({ agentId, fileChanges }: ConfigWithSkillsProps) {
  const [view, setView] = useState<ConfigView>(() => getInitialConfigView(agentId));

  const switchView = useCallback((nextView: ConfigView) => {
    setView(nextView);
    persistConfigView(nextView, agentId);
  }, [agentId]);

  const handleFileViewChange = useCallback((value: string) => {
    if (value === SKILLS_VIEW_OPTION.value) switchView('skills');
  }, [switchView]);

  const handleSkillsPickerChange = useCallback((value: string) => {
    if (value === SKILLS_VIEW_OPTION.value) return;
    rememberSelectedConfigFile(agentId, value);
    switchView('files');
  }, [agentId, switchView]);

  if (view === 'files') {
    return (
      <ConfigTab
        key={agentId}
        agentId={agentId}
        fileChanges={fileChanges}
        viewOptions={[SKILLS_VIEW_OPTION]}
        onViewChange={handleFileViewChange}
      />
    );
  }

  return (
    <SkillsTab
      key={agentId}
      agentId={agentId}
      picker={(
        <InlineSelect
          inline
          value={SKILLS_VIEW_OPTION.value}
          onChange={handleSkillsPickerChange}
          options={CONFIG_PICKER_OPTIONS}
          ariaLabel="Select config file"
          triggerClassName={CONFIG_SELECT_TRIGGER_CLASS}
          menuClassName={CONFIG_SELECT_MENU_CLASS}
        />
      )}
    />
  );
}

/** From this width on, in design pixels, the list and a page stand side by side. */
const WIDE = 940;

const NOBODY: Readonly<Record<string, boolean>> = {};

/** The last focus request this panel applied. Module scope, so a panel that mounts afresh (the compact
 *  one does on every open) does not replay a request that is still set but already handled. */
let lastAppliedFocusNonce: number | null = null;

/** The wide tab that was open last, for the button of the compact layout that leads past Agents. */
let lastWideTab: PanelTab = 'memory';

/** Whether `element` is wide enough for a list and a page beside each other. */
function useWide(): [boolean, (element: HTMLDivElement | null) => void] {
  const [wide, setWide] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const attach = useCallback((element: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const measure = () => {
      const { width } = element.getBoundingClientRect();
      const unit = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 15;
      if (width > 0 && unit > 0) setWide(width / unit >= WIDE);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(element);
  }, []);
  return [wide, attach];
}

/** A control that would change something, under the pointer or the focus of this event. */
function changingControl(event: SyntheticEvent): Element | null {
  return event.target instanceof Element ? event.target.closest('[data-changes]') : null;
}

/** Puts the state of a tab in front of what it shows, for the tabs that do not say it themselves yet. */
function WithState({ source, children }: { source: PanelSource; children: ReactNode }) {
  const load = usePanelLoad(source);
  const { compact } = usePanel();
  return (
    <>
      {load.state !== 'ready' && <PanelLead load={load} />}
      <div className="workspace-pane min-h-0 flex-1" data-compact={compact} hidden={!load.readable}>{children}</div>
    </>
  );
}

interface TabContentProps extends PanelValue {
  name: string;
  /** Its tab was opened once. From then on it stays. */
  visited: boolean;
  children: ReactNode;
}

/** One tab's content, with what it needs to know about the panel around it. */
function TabContent({ name, visited, children, tab, active, wide, compact, lost, tell, request }: TabContentProps) {
  const value = useMemo<PanelValue>(
    () => ({ tab, active, wide, compact, lost, tell, request }),
    [tab, active, wide, compact, lost, tell, request],
  );
  return (
    <div className="panel-tabpanel" role="tabpanel" id={tabPanelId(tab)} aria-labelledby={tabId(tab)} hidden={!active}>
      {visited && (
        <PanelContext.Provider value={value}>
          <ShownContext.Provider value={active}>
            <PanelErrorBoundary name={name}>
              <Suspense fallback={null}>{children}</Suspense>
            </PanelErrorBoundary>
          </ShownContext.Provider>
        </PanelContext.Provider>
      )}
    </div>
  );
}

interface WorkspacePanelProps {
  /** The list of agents: the first tab. */
  agents: ReactNode;
  workspaceAgentId: string;
  memories: Memory[];
  onRefreshMemories: (signal?: AbortSignal) => void | Promise<void>;
  memoriesLoading?: boolean;
  memoriesFailed?: boolean;
  /** Why the last read of the memories failed. */
  memoriesError?: string | null;
  /** The name of the agent whose workspace this is, for the words about its memory and files. */
  workspaceAgentName?: string;
  /** True when the workspace lives in a remote sandbox (gateway RPC mode). */
  remoteWorkspace?: boolean;
  /** The panel under the top bar of a phone or a narrow window. */
  compact?: boolean;
  /** Which button of the compact layout opened it: the one for Agents, or the one for the other tabs. */
  opensAt?: 'agents' | 'wide';
  /** Switch the app to full kanban board view. */
  onOpenBoard?: () => void;
  /** Open a specific task in the full board view. */
  onOpenTask?: (taskId: string) => void;
  /** Open a cron's model and effort in the Models view. */
  onOpenCronModels?: (cronId: string) => void;
  /** Switch to a tab from outside (and, for crons, focus one row). Each new `nonce` is applied once. */
  focusRequest?: { tab: PanelTab; cronId?: string; memory?: { agent: string; item: Memory }; nonce: number } | null;
  /** Recent file.changed events (SSE), oldest first; the Config tab reloads its file when that file changes. */
  fileChanges?: FileTreeChangeEvent[];
}

export function WorkspacePanel({
  agents,
  workspaceAgentId,
  workspaceAgentName = 'This agent',
  memories,
  onRefreshMemories,
  memoriesLoading,
  memoriesFailed,
  memoriesError,
  remoteWorkspace = false,
  compact = false,
  opensAt,
  onOpenBoard,
  onOpenTask,
  onOpenCronModels,
  focusRequest,
  fileChanges,
}: WorkspacePanelProps) {
  const { kanbanVisible } = useSettings();
  const panel = useSidePanelState();
  const { openTab, setWhole } = panel;
  const tab: PanelTab = panel.tab === 'tasks' && !kanbanVisible ? 'agents' : panel.tab;
  const whole = panel.whole && !compact && tab !== 'agents';

  const [visited, setVisited] = useState<ReadonlySet<PanelTab>>(() => new Set([tab]));
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]));

  const lost = useLostConnection();
  const cut = lost.since !== null;
  const toast = useToast();
  const { show: tell } = toast;
  const [wide, body] = useWide();

  // The turned-off board takes its tab along, also as the one that is remembered
  useEffect(() => {
    if (!kanbanVisible && panel.tab === 'tasks') openTab('agents');
  }, [kanbanVisible, panel.tab, openTab]);

  useEffect(() => {
    if (tab !== 'agents') lastWideTab = tab;
  }, [tab]);
  const openedAt = useRef(opensAt);
  useLayoutEffect(() => {
    // A request that waits names its own tab
    if (openedAt.current === 'agents') openTab('agents');
    else if (openedAt.current === 'wide') openTab(lastWideTab);
  }, [openTab]);

  useEffect(() => {
    const timer = setTimeout(() => {
      for (const load of [loadMemoryList, loadKanbanQuickView]) void load().catch(() => {});
    }, FETCH_TABS_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  const crons = useCrons({ active: tab === 'crons' });
  useEffect(() => {
    if (crons.loaded) publishSignals({ failingCrons: failingCrons(crons.jobs) });
  }, [crons.jobs, crons.loaded]);

  const [request, setRequest] = useState<(PanelRequest & { tab: PanelTab }) | null>(null);
  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === lastAppliedFocusNonce) return;
    lastAppliedFocusNonce = focusRequest.nonce;
    openTab(focusRequest.tab);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-time sync from a request prop
    setRequest(focusRequest);
  }, [focusRequest, openTab]);

  // ── Lamps ──
  const questions = useQuestionsContext()?.state;
  const asking = useKept(useMemo(() => (questions ? sessionsAwaitingAnswer(questions) : NOBODY), [questions]), cut);
  const signals = usePanelSignals();
  const lamps = useMemo<TabLamps>(() => {
    const failing = crons.unavailable ? null : signals.failingCrons;
    return {
      crons: failing ? { state: 'error', label: countsInWords([[failing, 'failed']]) } : null,
      tasks: tasksThatNeedYou(signals, asking) ? { state: 'operator', label: 'Waiting on you' } : null,
    };
  }, [signals, asking, crons.unavailable]);

  // ── The whole window ──
  const wholeButton = useRef<HTMLButtonElement>(null);
  const leaveWhole = useCallback(() => {
    setWhole(false);
    wholeButton.current?.focus({ preventScroll: true });
  }, [setWhole]);
  useBackHandler(whole, leaveWhole);
  useEffect(() => {
    if (!whole) return;
    // It lies over the chat, so Escape is its own and does not reach a reply nobody sees
    const press = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isModalDialogOpen()) return;
      event.preventDefault();
      leaveWhole();
    };
    document.addEventListener('keydown', press);
    return () => document.removeEventListener('keydown', press);
  }, [whole, leaveWhole]);

  // ── Not connected: what would change something says why it does not ──
  const refuse = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    tell({ text: 'Not connected, so nothing was changed.' });
  };
  const refusals = cut ? {
    onClickCapture: (event: SyntheticEvent) => { if (changingControl(event)) refuse(event); },
    // Neither picked up nor written in
    onPointerDownCapture: (event: SyntheticEvent) => { if (changingControl(event)) event.stopPropagation(); },
    onKeyDownCapture: (event: KeyboardEvent) => {
      const control = changingControl(event);
      // The press of a button or a link follows as a click
      if (!control || control.matches('button, a') || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.length === 1 || ['Enter', 'Backspace', 'Delete'].includes(event.key)) refuse(event);
    },
  } : {};

  const memoryTarget = request?.memory;
  const [dismissedMemory, dismissMemory] = useState<number>();
  const showMemory = memoryTarget && memoryTarget.agent === workspaceAgentId && request.nonce !== dismissedMemory
    && focusRequest?.nonce === request.nonce && focusRequest.memory !== undefined;
  const selectedMemory = showMemory && memories.find(row => row.type === memoryTarget.item.type
    && row.date === memoryTarget.item.date && row.text === memoryTarget.item.text);

  const show = (id: PanelTab, name: string, content: ReactNode) => (
    <TabContent
      name={name}
      visited={visited.has(id)}
      tab={id}
      active={tab === id}
      wide={wide}
      compact={compact}
      lost={lost}
      tell={tell}
      request={request?.tab === id ? request : null}
    >
      {content}
    </TabContent>
  );

  return (
    <section
      className={`side-panel ${compact ? (opensAt === 'agents' ? 'h-[65dvh]' : 'h-full') : ''}`}
      aria-label="Side panel"
      data-tab={tab}
      data-compact={compact ? '' : undefined}
      data-cut={cut ? '' : undefined}
      {...refusals}
    >
      <div className="panel-head">
        <WorkspaceTabs activeTab={tab} onTabChange={openTab} lamps={lamps} showTasks={kanbanVisible} />
        {tab !== 'agents' && !compact && (
          <ToolButton
            ref={wholeButton}
            className="panel-whole"
            icon={whole ? Minimize2 : Maximize2}
            label={whole ? 'Back beside the chat' : 'Use the whole window'}
            onClick={() => setWhole(!whole)}
          />
        )}
      </div>
      <div className="panel-body" ref={body}>
        {show('agents', 'Agents', agents)}
        {show('memory', 'Memory', (
          <WithState
            source={{
              words: PANEL_WORDS.memory(workspaceAgentName),
              known: memories.length > 0 || (!memoriesLoading && !memoriesFailed),
              error: memoriesFailed ? memoriesError || 'Failed to load memories' : null,
              retry: () => void onRefreshMemories(),
            }}
          >
            {showMemory && (
              <section key={request.nonce} className="flex h-full flex-col" aria-label="Selected memory">
                <div className="flex items-center justify-between border-b border-border p-2 text-sm">
                  <span className="text-muted-foreground">{memoryTarget.item.date ?? 'Saved memory'}</span>
                  <button type="button" className="shell-chip" onClick={() => dismissMemory(request.nonce)}>All memories</button>
                </div>
                <p tabIndex={0} className="overflow-y-auto whitespace-pre-wrap p-3 text-sm leading-relaxed [overflow-wrap:anywhere]">
                  {selectedMemory ? selectedMemory.text : memoriesLoading ? 'Loading memory…' : 'This memory has changed or is no longer available.'}
                </p>
              </section>
            )}
            <div className={showMemory ? 'hidden' : 'h-full'}>
              {workspaceAgentId && (
                <MemoryList
                  key={workspaceAgentId}
                  agentId={workspaceAgentId}
                  memories={memories}
                  onRefresh={onRefreshMemories}
                  isLoading={memoriesLoading}
                  loadFailed={memoriesFailed}
                  remoteWorkspace={remoteWorkspace}
                  hideHeader
                  compact={compact}
                />
              )}
            </div>
          </WithState>
        ))}
        {show('crons', 'Crons', (
          <WithState
            source={{ words: PANEL_WORDS.crons, offered: !crons.unavailable, known: crons.loaded, error: crons.loadError, retry: () => void crons.fetchJobs() }}
          >
            <CronsTab
              crons={crons}
              focusCronId={request?.tab === 'crons' ? request.cronId ?? null : null}
              focusNonce={request?.nonce}
              onOpenModels={onOpenCronModels}
            />
          </WithState>
        ))}
        {kanbanVisible && show('tasks', 'Tasks', (
          <WithState source={{ words: PANEL_WORDS.tasks, known: true }}>
            <KanbanQuickView
              active={tab === 'tasks'}
              onOpenBoard={onOpenBoard ?? (() => {})}
              onOpenTask={(task) => onOpenTask ? onOpenTask(task.id) : onOpenBoard?.()}
            />
          </WithState>
        ))}
        {show('config', 'Config', (
          <WithState source={{ words: PANEL_WORDS.config(workspaceAgentName), known: true }}>
            {workspaceAgentId && <ConfigWithSkills key={workspaceAgentId} agentId={workspaceAgentId} fileChanges={fileChanges} />}
          </WithState>
        ))}
      </div>
      <Toast control={toast} />
    </section>
  );
}
