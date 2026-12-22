/**
 * WorkspacePanel: tabbed container replacing the standalone MemoryList.
 * Tabs: Memory, Crons, Kanban, Config (with Files/Skills sub-views)
 * Active tab persisted in localStorage. Content lazy-loaded per tab.
 * Each panel owns the toolbar under its tabs.
 */

import './workspace.css';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useState, useCallback, lazy, Suspense, useEffect } from 'react';
import { WorkspaceTabs, type TabId } from './WorkspaceTabs';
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

const MemoryList = lazy(() => import('@/features/dashboard/MemoryList').then(m => ({ default: m.MemoryList })));
const KanbanQuickView = lazy(() =>
  import('@/features/kanban/KanbanQuickView').then((module) => ({
    default: module.KanbanQuickView,
  })),
);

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

const STORAGE_KEY = 'nerve-workspace-tab';

function getInitialTab(canShowKanban: boolean): TabId {
  const allowedTabs: TabId[] = canShowKanban
    ? ['memory', 'crons', 'config', 'kanban']
    : ['memory', 'crons', 'config'];
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && allowedTabs.includes(stored as TabId)) {
      return stored as TabId;
    }
  } catch {
    /* ignore */
  }
  return 'memory';
}

/** The last focus request this panel applied. Module scope, so a panel that mounts afresh (the compact
 *  one does on every open) does not replay a request that is still set but already handled. */
let lastAppliedFocusNonce: number | null = null;

interface WorkspacePanelProps {
  /** null while the board is loading, undefined when workspace should fetch its own badge. */
  backgroundCronCount?: number | null;
  workspaceAgentId: string;
  memories: Memory[];
  onRefreshMemories: (signal?: AbortSignal) => void | Promise<void>;
  memoriesLoading?: boolean;
  memoriesFailed?: boolean;
  /** True when the workspace lives in a remote sandbox (gateway RPC mode). */
  remoteWorkspace?: boolean;
  /** Render in compact dropdown mode (chat-first topbar panel). */
  compact?: boolean;
  /** Switch the app to full kanban board view. */
  onOpenBoard?: () => void;
  /** Open a specific task in the full board view. */
  onOpenTask?: (taskId: string) => void;
  /** Open a cron's model and effort in the Models view. */
  onOpenCronModels?: (cronId: string) => void;
  /** Switch to a tab from outside (and, for crons, focus one row). Each new `nonce` is applied once. */
  focusRequest?: { tab: TabId; cronId?: string; memory?: { agent: string; item: Memory }; nonce: number } | null;
  /** Recent file.changed events (SSE), oldest first; the Config tab reloads its file when that file changes. */
  fileChanges?: FileTreeChangeEvent[];
}

export function WorkspacePanel({
  backgroundCronCount,
  workspaceAgentId,
  memories,
  onRefreshMemories,
  memoriesLoading,
  memoriesFailed,
  remoteWorkspace = false,
  compact = false,
  onOpenBoard,
  onOpenTask,
  onOpenCronModels,
  focusRequest,
  fileChanges,
}: WorkspacePanelProps) {
  const { kanbanVisible } = useSettings();
  const [activeTab, setActiveTab] = useState<TabId>(() => getInitialTab(kanbanVisible));
  const [visitedTabs, setVisitedTabs] = useState<Set<TabId>>(() => new Set([activeTab]));
  // Once opened, the tab owns its count so edits are reflected immediately.
  const loadBadge = backgroundCronCount === undefined || visitedTabs.has('crons');
  const crons = useCrons({ active: activeTab === 'crons', loadBadge });

  const handleTabChange = useCallback((tab: TabId) => {
    setActiveTab(tab);
    setVisitedTabs(prev => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
    try {
      localStorage.setItem(STORAGE_KEY, tab);
    } catch {
      /* ignore */
    }
  }, []);

  // The cron is handed to CronsTab in the same render that shows the tab, so its row can scroll
  const [dismissedMemory, dismissMemory] = useState<number>();
  const [focusCronId, setFocusCronId] = useState<string | null>(null);
  // Each request has its own nonce, so asking for the same cron again lands again
  const [focusNonce, setFocusNonce] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === lastAppliedFocusNonce) return;
    lastAppliedFocusNonce = focusRequest.nonce;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-time sync from a request prop
    handleTabChange(focusRequest.tab);
    setFocusCronId(focusRequest.tab === 'crons' ? focusRequest.cronId ?? null : null);
    setFocusNonce(focusRequest.nonce);
  }, [focusRequest, handleTabChange]);

  useEffect(() => {
    if (kanbanVisible) return;

    if (activeTab === 'kanban') {
      const timeoutId = window.setTimeout(() => {
        handleTabChange('memory');
      }, 0);
      return () => window.clearTimeout(timeoutId);
    }

    try {
      if (localStorage.getItem(STORAGE_KEY) === 'kanban') {
        localStorage.setItem(STORAGE_KEY, activeTab);
      }
    } catch {
      /* ignore */
    }
  }, [activeTab, kanbanVisible, handleTabChange]);

  const memoryTarget = focusRequest?.memory;
  const showMemory = memoryTarget && memoryTarget.agent === workspaceAgentId && focusRequest.nonce === focusNonce
    && focusRequest.nonce !== dismissedMemory;
  const selectedMemory = showMemory && memories.find(row => row.type === memoryTarget.item.type
    && row.date === memoryTarget.item.date && row.text === memoryTarget.item.text);

  return (
    <div
      className={`workspace-pane flex min-h-0 flex-col ${compact ? 'h-[70vh] max-h-[70vh]' : 'h-full'}`}
      data-compact={compact}
    >
      <WorkspaceTabs
        activeTab={activeTab}
        onTabChange={handleTabChange}
        cronCount={(loadBadge ? crons.activeCount : backgroundCronCount) || undefined}
        kanbanCount={undefined}
        showKanban={kanbanVisible}
      />
      <div className="flex-1 min-h-0 overflow-hidden">
        <div className={activeTab === 'memory' ? 'h-full' : 'hidden'} hidden={activeTab !== 'memory'} role="tabpanel" id="workspace-tabpanel-memory" aria-labelledby="workspace-tab-memory">
          {showMemory && (
            <section key={focusNonce} className="flex h-full flex-col" aria-label="Selected memory">
              <div className="flex items-center justify-between border-b border-border p-2 text-sm">
                <span className="text-muted-foreground">{memoryTarget.item.date ?? 'Saved memory'}</span>
                <button type="button" className="shell-chip" onClick={() => dismissMemory(focusNonce)}>All memories</button>
              </div>
              <p tabIndex={0} className="overflow-y-auto whitespace-pre-wrap p-3 text-sm leading-relaxed [overflow-wrap:anywhere]">
                {selectedMemory ? selectedMemory.text : memoriesLoading ? 'Loading memory…' : 'This memory has changed or is no longer available.'}
              </p>
            </section>
          )}
          <div className={showMemory ? 'hidden' : 'h-full'}>
            {workspaceAgentId && visitedTabs.has('memory') && (
              <Suspense fallback={<LoadingStatus label="Loading memories" />}>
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
              </Suspense>
            )}
          </div>
        </div>
        <div className={activeTab === 'crons' ? 'h-full' : 'hidden'} hidden={activeTab !== 'crons'} role="tabpanel" id="workspace-tabpanel-crons" aria-labelledby="workspace-tab-crons">
          {visitedTabs.has('crons') && (
            <CronsTab crons={crons} focusCronId={focusCronId} focusNonce={focusNonce} onOpenModels={onOpenCronModels} />
          )}
        </div>
        <div className={activeTab === 'config' ? 'h-full' : 'hidden'} hidden={activeTab !== 'config'} role="tabpanel" id="workspace-tabpanel-config" aria-labelledby="workspace-tab-config">
          {workspaceAgentId && visitedTabs.has('config') && <ConfigWithSkills key={workspaceAgentId} agentId={workspaceAgentId} fileChanges={fileChanges} />}
        </div>
        {kanbanVisible && (
          <div className={activeTab === 'kanban' ? 'h-full' : 'hidden'} hidden={activeTab !== 'kanban'} role="tabpanel" id="workspace-tabpanel-kanban" aria-labelledby="workspace-tab-kanban">
            {visitedTabs.has('kanban') && (
              <Suspense fallback={<LoadingStatus label="Loading tasks" />}>
                <KanbanQuickView
                  active={activeTab === 'kanban'}
                  onOpenBoard={onOpenBoard ?? (() => {})}
                  onOpenTask={(task) => onOpenTask ? onOpenTask(task.id) : onOpenBoard?.()}
                />
              </Suspense>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
