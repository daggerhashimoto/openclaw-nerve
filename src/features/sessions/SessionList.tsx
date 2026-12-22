import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useRef, useEffect, useLayoutEffect, useMemo, useState, useCallback } from 'react';
import type { Session } from '@/types';
import { getSessionKey } from '@/types';
import type { AgentRemovalInfo, RemoveAgentOpts, SpawnSessionOpts } from '@/contexts/SessionContext';
import { cn } from '@/lib/utils';
import { DEFAULT_CONTEXT_LIMIT } from '@/lib/constants';
import { SessionSkeletonGroup } from '@/components/skeletons';
import { buildAgentSidebarTree, buildSessionTree, defaultSessionExpanded, flattenTree, getSessionType, type TreeNode } from './sessionTree';
import { isSessionLive, sessionPaneState } from '@/lib/paneState';
import { getSessionDisplayLabel, isTopLevelAgentSessionKey } from './sessionKeys';
import { useSessionFilters } from './SessionFilters';
import type { ReplyMarker } from './replyMarkers';
import { SessionNode } from './SessionNode';
import { getRootAgentId } from './sessionKeys';
import { setAgentHue, shadeFor, useAgentHues } from '@/lib/agentColors';
import type { GranularAgentState } from '@/types';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useGatewayLacks, useSubagentSpawnAbsent } from '@/lib/gatewayMethods';
import { AlertTriangle, ArrowDownToLine, EyeOff, Plus, RefreshCw } from 'lucide-react';
import { SpawnAgentDialog } from './SpawnAgentDialog';
import { isUndeletableSessionKey } from './sessionDeletion';
import { usePinnedSessions } from './pinnedSessions';
import { anythingHidden, chatChannelOf, pruneHiddenRows, useHiddenRows } from './hiddenRows';
import { HideRowsDialog, type CronRowOption } from './HideRowsDialog';

interface SessionListProps {
  sessions: Session[];
  currentSession: string;
  busyState: Record<string, boolean>;
  agentStatus?: Record<string, GranularAgentState>;
  /** Tokens each session has written in its current run, added to its total while it writes. */
  streamedTokens?: Record<string, number>;
  unreadSessions?: Record<string, boolean>;
  night?: boolean;
  replyMarkers?: ReadonlyMap<string, ReplyMarker | undefined>;
  onMarkRead?: (key: string) => void;
  nextUnread?: string;
  /** Sessions whose agent waits on an ask_user answer. */
  awaitingSessions?: Record<string, boolean>;
  onSelect: (key: string) => void;
  /** Called when a row is about to be chosen (pointer on it, focus), so its room can start loading. */
  onPrefetch?: (key: string) => void;
  onRefresh: () => void;
  onDelete?: (sessionKey: string) => Promise<void>;
  /** Removes a top-level agent through agents.delete; offered on top-level agent rows when given. */
  onRemoveAgent?: (agentId: string, opts: RemoveAgentOpts) => Promise<void>;
  /** Looks up the agent's workspace for the remove dialog, which shows it and what Trash will do with it. */
  getAgentRemovalInfo?: (agentId: string) => Promise<AgentRemovalInfo | null>;
  onSpawn?: (opts: SpawnSessionOpts) => Promise<void | boolean>;
  onRename?: (sessionKey: string, label: string) => Promise<void>;
  onAbort?: (sessionKey: string) => Promise<void>;
  /** Opens an agent's models and efforts. */
  onOpenModels?: (agentId: string) => void;
  isLoading?: boolean;
  /** The rows are from before the line dropped; the gateway has not listed them again yet. */
  isStale?: boolean;
  agentName?: string;
  /** Render in compact dropdown mode (chat-first topbar panel). */
  compact?: boolean;
}

/** Every node in row order, ignoring collapse: used to find every agent family present. */
function flattenAll(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function countDescendants(node: ReturnType<typeof buildSessionTree>[number]): number {
  return node.children.reduce((total, child) => total + 1 + countDescendants(child), 0);
}

function findNodeByKey(nodes: ReturnType<typeof buildSessionTree>, key: string): ReturnType<typeof buildSessionTree>[number] | null {
  const queue = [...nodes];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.key === key) return node;
    queue.push(...node.children);
  }
  return null;
}

/** Why the gateway refused a rename, in a few words for the line under the field. */
function describeRenameFailure(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (/^label already in use\b/i.test(message)) return 'Name already in use';
  const reason = message.replace(/^invalid label:\s*/i, 'Name ');
  if (!reason) return 'Rename failed';
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

type RemoveMode = 'keep' | 'trash';

/** The two ways an agent can leave OpenClaw, as agents.delete's deleteFiles flag offers them. */
const REMOVE_MODES: { value: RemoveMode; label: string }[] = [
  { value: 'keep', label: 'Keep files on disk' },
  { value: 'trash', label: 'Move files to Trash' },
];

/** Why the workspace stays, for each way it can overlap another agent's (AgentRemovalInfo). */
const OVERLAP_REASONS: Record<NonNullable<AgentRemovalInfo['overlap']>['relation'], (agentId: string) => string> = {
  inside: (agentId) => `it sits inside ${agentId}'s workspace`,
  contains: (agentId) => `${agentId}'s workspace sits inside it`,
  same: (agentId) => `${agentId} uses the same folder`,
};

/**
 * What a mode does with the agent's files. agents.delete never moves a workspace that overlaps
 * another agent's to the Trash, so the Trash hint says so when the lookup found one.
 */
function removeModeHint(mode: RemoveMode, workspace: AgentRemovalInfo | undefined): string {
  if (mode === 'keep') return 'Its workspace, memory and history stay where they are.';
  if (!workspace) return "Its sessions and state go to the system Trash, and its workspace too unless it overlaps another agent's workspace.";
  if (workspace.overlap) {
    const reason = OVERLAP_REASONS[workspace.overlap.relation](workspace.overlap.agentId);
    return `Its sessions and state go to the system Trash. Its workspace stays: ${reason}.`;
  }
  return 'Its workspace, sessions and state go to the system Trash.';
}

function findAncestorKeys(nodes: TreeNode[], targetKey: string): string[] {
  for (const node of nodes) {
    if (node.key === targetKey) return [];
    const childPath = findAncestorKeys(node.children, targetKey);
    if (childPath.length > 0 || node.children.some((c) => c.key === targetKey)) {
      return [node.key, ...childPath];
    }
  }
  return [];
}

/** Sidebar list of agent sessions with tree structure and context menus. */
export function SessionList({ sessions, currentSession, busyState, agentStatus, streamedTokens, unreadSessions, night = false, replyMarkers, onMarkRead, nextUnread, awaitingSessions, onSelect, onPrefetch, onRefresh, onDelete: onDeleteProp, onRemoveAgent: onRemoveAgentProp, getAgentRemovalInfo, onSpawn: onSpawnProp, onRename: onRenameProp, onAbort, onOpenModels, isLoading, isStale = false, agentName = 'Agent', compact = false }: SessionListProps) {
  // An action whose gateway method is known to be absent is not offered: the row loses that control.
  // A new session is a top-level agent (agents.create) or a subagent (see useSubagentSpawnAbsent).
  const deleteAbsent = useGatewayLacks('sessions.delete');
  const removeAbsent = useGatewayLacks('agents.delete');
  const renameAbsent = useGatewayLacks('sessions.patch');
  const createAgentAbsent = useGatewayLacks('agents.create');
  const subagentAbsent = useSubagentSpawnAbsent();
  const spawnAbsent = createAgentAbsent && subagentAbsent;
  const onDelete = deleteAbsent ? undefined : onDeleteProp;
  const onRemoveAgent = removeAbsent ? undefined : onRemoveAgentProp;
  const onRename = renameAbsent ? undefined : onRenameProp;
  const onSpawn = spawnAbsent ? undefined : onSpawnProp;
  const [deleteTarget, setDeleteTarget] = useState<{ key: string; remove: NonNullable<SessionListProps['onDelete']>; label: string; descendantCount: number; isRootAgent: boolean; error?: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{ agentId: string; label: string; info?: AgentRemovalInfo; error?: string } | null>(null);
  const [removeMode, setRemoveMode] = useState<RemoveMode>('keep');
  const [removing, setRemoving] = useState(false);
  // Set at once on confirm, so a second click before the button re-renders disabled sends nothing.
  const removingRef = useRef(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [hideOpen, setHideOpen] = useState(false);
  const [hidden, setHidden] = useHiddenRows();
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  // The open edit: the name it opened with, the name the gateway last refused, and whether a save is in flight.
  // A ref, so a blur fired as the field closes or while a save runs cannot send the name again.
  const renameRef = useRef<{ key: string; original: string; refused: string | null; saving: boolean } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [expandedState, setExpandedState] = useState<Record<string, boolean>>({});
  const { pinnedKeys, togglePin } = usePinnedSessions();

  // Keep latest handlers and tree in refs so memoized SessionNode rows never invoke stale closures.
  const onDeleteRef = useRef(onDelete);
  const onAbortRef = useRef(onAbort);
  const getAgentRemovalInfoRef = useRef(getAgentRemovalInfo);
  const treeRef = useRef<TreeNode[]>([]);
  useLayoutEffect(() => {
    onDeleteRef.current = onDelete;
    onAbortRef.current = onAbort;
    getAgentRemovalInfoRef.current = getAgentRemovalInfo;
  });

  const handleDelete = useCallback(async () => {
    if (!deleteTarget || !onDelete) return;
    setDeleting(true);
    setDeleteTarget({ ...deleteTarget, error: undefined });
    try {
      await deleteTarget.remove(deleteTarget.key);
      setDeleteTarget(null);
    } catch (err) {
      console.error('Failed to delete session:', err);
      // Keep the dialog open so the operator can see why nothing, or only part of the tree, was deleted.
      setDeleteTarget({ ...deleteTarget, remove: onDeleteRef.current ?? deleteTarget.remove,
        error: err instanceof Error ? err.message : String(err) });
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, onDelete]);

  const handleRemoveAgent = useCallback(async () => {
    if (!removeTarget || !onRemoveAgent || removingRef.current) return;
    removingRef.current = true;
    setRemoving(true);
    setRemoveTarget((target) => (target ? { ...target, error: undefined } : target));
    try {
      await onRemoveAgent(removeTarget.agentId, { deleteFiles: removeMode === 'trash' });
      setRemoveTarget(null);
    } catch (err) {
      console.error('Failed to remove agent:', err);
      // Keep the dialog open with the gateway's reason; nothing was removed.
      const error = err instanceof Error ? err.message : String(err);
      setRemoveTarget((target) => (target ? { ...target, error } : target));
    } finally {
      removingRef.current = false;
      setRemoving(false);
    }
  }, [removeTarget, removeMode, onRemoveAgent]);

  const startRename = useCallback((sessionKey: string, currentLabel: string) => {
    renameRef.current = { key: sessionKey, original: currentLabel.trim(), refused: null, saving: false };
    setRenamingKey(sessionKey);
    setRenameValue(currentLabel);
    setRenameError(null);
    setTimeout(() => renameInputRef.current?.focus(), 0);
  }, []);

  const cancelRename = useCallback(() => {
    renameRef.current = null;
    setRenamingKey(null);
    setRenameError(null);
  }, []);

  const commitRename = useCallback(async () => {
    const edit = renameRef.current;
    if (!edit || edit.saving) return;
    const label = renameValue.trim();
    // An empty or unchanged name is not a rename: close without asking the gateway.
    if (!onRename || !label || label === edit.original) {
      cancelRename();
      return;
    }
    edit.saving = true;
    try {
      await onRename(edit.key, label);
      if (renameRef.current === edit) cancelRename();
    } catch (err) {
      if (renameRef.current !== edit) {
        console.error('Failed to rename session:', err);
        return;
      }
      // Keep the field open with what the operator typed, and say why.
      edit.refused = label;
      setRenameError(describeRenameFailure(err));
    } finally {
      edit.saving = false;
    }
  }, [renameValue, onRename, cancelRename]);

  const blurRename = useCallback(() => {
    const edit = renameRef.current;
    // Leaving a refused name as it was abandons the edit instead of sending it again.
    if (edit?.refused && edit.refused === renameValue.trim()) {
      cancelRename();
      return;
    }
    void commitRename();
  }, [renameValue, commitRename, cancelRename]);

  const handleRenameChange = useCallback((value: string) => {
    setRenameValue(value);
  }, []);

  const activeAncestorsRef = useRef<ReadonlySet<string>>(new Set());
  const largeBranchesRef = useRef<ReadonlySet<string>>(new Set());

  const handleToggleExpand = useCallback((key: string) => {
    setExpandedState((prev) => {
      const defaultOpen = activeAncestorsRef.current.has(key) || (defaultSessionExpanded(key) && !largeBranchesRef.current.has(key));
      return { ...prev, [key]: !(prev[key] ?? defaultOpen) };
    });
  }, []);

  const prevPercentsRef = useRef<Record<string, number>>({});

  // A first reading after a gap is not evidence that a subagent is working.
  const { percents, growingSessions } = useMemo(() => {
    const percents: Record<string, number> = {};
    const growingSessions: Record<string, boolean> = {};
    for (const session of sessions) {
      if (session.totalTokens == null) continue;
      const limit = session.contextTokens || DEFAULT_CONTEXT_LIMIT;
      const pct = Math.min(100, Math.round((session.totalTokens / limit) * 100));
      const key = getSessionKey(session);
      const prev = prevPercentsRef.current[key];
      percents[key] = pct;
      growingSessions[key] = prev !== undefined && pct > prev;
    }
    return { percents, growingSessions };
  }, [sessions]);

  useEffect(() => {
    // Rows kept over a dropped line are such a gap: what grew meanwhile may be long over.
    prevPercentsRef.current = isStale ? {} : percents;
  }, [percents, isStale]);

  // Build tree and flatten for rendering; pinned rows lead their siblings
  const tree = useMemo(() => buildAgentSidebarTree(sessions, { pinnedKeys }), [sessions, pinnedKeys]);
  useLayoutEffect(() => {
    treeRef.current = tree;
  }, [tree]);
  // The column shows the tree without the rows the operator hid; the full tree still answers
  // what a delete takes and which crons the hide dialog lists.
  const { visible: visibleTree, hiddenCount } = useMemo(
    () => pruneHiddenRows(tree, hidden, currentSession),
    [tree, hidden, currentSession],
  );
  // Keep ancestors of the currently active session expanded by default (e.g. an open cron run after reload)
  // while still honoring an explicit user collapse in expandedState.
  const activeAncestorKeys = useMemo(
    () => new Set(currentSession ? findAncestorKeys(visibleTree, currentSession) : []),
    [visibleTree, currentSession],
  );
  // A long family of idle subagents should not push the rest of the fleet off the panel.
  const largeBranches = useMemo(() => new Set(night
    ? flattenAll(visibleTree).filter(node => node.children.length > 5).map(node => node.key)
    : []), [night, visibleTree]);
  useEffect(() => {
    activeAncestorsRef.current = activeAncestorKeys;
    largeBranchesRef.current = largeBranches;
  }, [activeAncestorKeys, largeBranches]);
  const effectiveExpandedState = useMemo(() => {
    if (activeAncestorKeys.size === 0 && !largeBranches.size) return expandedState;
    const next: Record<string, boolean> = { ...expandedState };
    for (const key of activeAncestorKeys) {
      if (next[key] === undefined) next[key] = true;
    }
    for (const key of largeBranches) next[key] ??= false;
    return next;
  }, [activeAncestorKeys, expandedState, largeBranches]);
  const filters = useSessionFilters(night, visibleTree, { busyState, agentStatus, unreadSessions, awaitingSessions, growingSessions });
  const normalRows = useMemo(
    () => flattenTree(visibleTree, effectiveExpandedState),
    [visibleTree, effectiveExpandedState],
  );
  const flatNodes = filters?.visible ?? normalRows;
  const cronOptions = useMemo<CronRowOption[]>(() => {
    const options: CronRowOption[] = [];
    const walk = (nodes: TreeNode[], agent: string) => {
      for (const node of nodes) {
        const label = getSessionDisplayLabel(node.session, agentName);
        if (getSessionType(node.key) === 'cron') options.push({ key: node.key, agent, label });
        walk(node.children, agent);
      }
    };
    for (const root of tree) {
      // "Kim (main)" names the agent's main chat; the dialog names the agent, "Kim".
      const rootLabel = getSessionDisplayLabel(root.session, agentName);
      const suffix = ` (${getRootAgentId(root.key) ?? ''})`;
      walk(root.children, rootLabel.endsWith(suffix) ? rootLabel.slice(0, -suffix.length) : rootLabel);
    }
    return options;
  }, [tree, agentName]);
  const channelOptions = useMemo(() => {
    const channels: string[] = [];
    for (const node of flattenAll(tree)) {
      const channel = chatChannelOf(node.key);
      if (channel && !channels.includes(channel)) channels.push(channel);
    }
    return channels;
  }, [tree]);

  // One identity hue per agent family, assigned on first sight and remembered; children take lighter shades.
  const rootAgentIds = useMemo(() => {
    const ids: string[] = [];
    for (const node of flattenAll(tree)) {
      const id = getRootAgentId(node.key);
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }, [tree]);
  const { hueFor } = useAgentHues(rootAgentIds);
  const hueForNode = useCallback((node: TreeNode): string | undefined => {
    const id = getRootAgentId(node.key);
    return id ? shadeFor(hueFor(id), node.depth) : undefined;
  }, [hueFor]);
  const sessionCount = useMemo(
    () => visibleTree.reduce((total, root) => total + 1 + countDescendants(root), 0),
    [visibleTree],
  );

  const handleSetDeleteTarget = useCallback((key: string, label: string) => {
    const currentDelete = onDeleteRef.current;
    if (!currentDelete) return;
    const targetNode = findNodeByKey(treeRef.current, key);
    setDeleteTarget({
      remove: currentDelete,
      key,
      label,
      descendantCount: targetNode ? countDescendants(targetNode) : 0,
      isRootAgent: isTopLevelAgentSessionKey(key),
    });
  }, []);

  const handleSetRemoveTarget = useCallback((key: string, label: string) => {
    const agentId = getRootAgentId(key);
    if (!agentId) return;
    setRemoveMode('keep');
    setRemoveTarget({ agentId, label });
    const lookupRemovalInfo = getAgentRemovalInfoRef.current;
    if (!lookupRemovalInfo) return;
    void lookupRemovalInfo(agentId).then((info) => {
      if (!info) return;
      // The dialog may have closed, or opened for another agent, while the lookup ran.
      setRemoveTarget((target) => (target && target.agentId === agentId ? { ...target, info } : target));
    });
  }, []);

  const handleAbortSession = useCallback((key: string) => {
    void onAbortRef.current?.(key);
  }, []);

  return (
    <div data-night-agents={night ? (compact ? 'compact' : 'desktop') : undefined} className={compact ? 'flex flex-col max-h-[65vh]' : 'h-full flex flex-col min-h-0'}>
      <div className="panel-header">
        <span className="panel-label">Agents</span>
        {sessionCount > 0 && (
          <span className="font-mono text-[0.8rem] tabular text-muted-foreground">
            {sessionCount}
            {hiddenCount > 0 && ` · ${hiddenCount} hidden`}
          </span>
        )}
        <div className="ml-auto flex items-center">
          {night && nextUnread && (
            <button type="button" onClick={() => onSelect(nextUnread)} aria-label="Next unread reply"
              title="Next unread reply (Alt + ↓)" className="shell-icon-button">
              <ArrowDownToLine size={14} />
            </button>
          )}
          {onSpawn && (
            <button
              type="button"
              onClick={() => setSpawnOpen(true)}
              aria-label="Create session"
              title="Create session"
              className="shell-icon-button px-0"
            >
              <Plus size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setHideOpen(true)}
            aria-label="Hide crons and subagents"
            title="Hide crons and subagents"
            data-active={anythingHidden(hidden) ? 'true' : undefined}
            className="shell-icon-button px-0"
          >
            <EyeOff size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh sessions"
            title="Refresh sessions"
            className="shell-icon-button px-0"
          >
            <RefreshCw size={14} aria-hidden="true" className={isLoading ? 'animate-spin' : undefined} />
          </button>
        </div>
      </div>
      {filters?.controls}
      <div className={compact ? 'overflow-y-auto' : 'flex-1 overflow-y-auto'}>
        {isLoading && flatNodes.length === 0 ? (
          <>
            <LoadingStatus label="Loading sessions" />
            <SessionSkeletonGroup count={4} />
          </>
        ) : flatNodes.length === 0 ? (
          <div className="flex min-h-[var(--row-unit)] items-center px-3 text-[0.8rem] text-muted-foreground">{filters?.visible ? 'No ' + filters.selected.toLowerCase() + ' sessions' : 'No active sessions'}</div>
        ) : flatNodes.map((node) => {
          const sessionKey = node.key;
          const sessionType = getSessionType(sessionKey);
          const isSubagent = sessionType === 'subagent';
          const isCron = sessionType === 'cron';
          const isCronRun = sessionType === 'cron-run';
          const isRootAgent = isTopLevelAgentSessionKey(sessionKey);
          const label = getSessionDisplayLabel(node.session, agentName);
          const isGrowing = growingSessions[sessionKey] ?? false;
          const rowAgentStatus = (isCron || isCronRun) ? undefined : agentStatus;
          const rowLive = isSessionLive(node.session, busyState, rowAgentStatus);
          const rowPaneState = sessionPaneState(node.session, {
            busyState,
            unreadSessions,
            agentStatus: rowAgentStatus,
            awaitingSessions,
          });
          const running = rowLive || (rowPaneState === 'off' && isGrowing && isSubagent && !rowAgentStatus?.[sessionKey]);
          const paneState = rowPaneState === 'off' && running ? 'live' : rowPaneState;
          const isActive = sessionKey === currentSession;
          // The writing animation can use deltas alone, but they are not a session total.
          const activityTokens = (node.session.totalTokens ?? 0) + (streamedTokens?.[sessionKey] ?? 0);
          const isExpanded = filters?.visible ? !filters.folded.has(sessionKey) : effectiveExpandedState[sessionKey] ?? node.isExpanded;
          const childCount = filters?.visible ? node.children.filter(child => filters.included.has(child.key)).length : node.children.length;
          // A top-level agent leaves through agents.delete; every other row keeps its session Delete.
          const isRemovableAgent = isRootAgent && Boolean(onRemoveAgent);
          const rowDelete = isRemovableAgent
            ? handleSetRemoveTarget
            : onDelete && !isUndeletableSessionKey(sessionKey) ? handleSetDeleteTarget : undefined;

          return (
            <SessionNode
              key={sessionKey}
              node={node}
              isActive={isActive}
              isGrowing={isGrowing}
              running={running}
              paneState={paneState}
              activityTokens={activityTokens}
              label={label}
              isExpanded={isExpanded}
              hasChildren={childCount > 0}
              night={night}
              childCount={night ? childCount : undefined}
              branchSummary={isExpanded ? undefined : filters?.summaries.get(sessionKey)}
              preview={night ? replyMarkers?.get(sessionKey)?.preview : undefined}
              onMarkRead={night ? onMarkRead : undefined}
              isRootAgent={isRootAgent}
              isSubagent={isSubagent}
              isCron={isCron}
              isCronRun={isCronRun}
              isUnread={unreadSessions?.[sessionKey] ?? false}
              isAwaitingAnswer={awaitingSessions?.[sessionKey] ?? false}
              isPinned={pinnedKeys.has(sessionKey)}
              isRenaming={renamingKey === sessionKey}
              renameValue={renameValue}
              renameError={renamingKey === sessionKey ? renameError : null}
              renameInputRef={renameInputRef}
              granularStatus={agentStatus?.[sessionKey]}
              hue={hueForNode(node)}
              agentId={getRootAgentId(sessionKey)}
              onPickColor={setAgentHue}
              onSelect={onSelect}
              onPrefetch={onPrefetch}
              onToggleExpand={filters?.visible ? filters.toggle : handleToggleExpand}
              onDelete={rowDelete}
              deleteLabel={isRemovableAgent ? 'Remove agent' : undefined}
              onStartRename={onRename ? startRename : undefined}
              onTogglePin={togglePin}
              onOpenModels={onOpenModels}
              onAbort={isActive && onAbort ? handleAbortSession : undefined}
              onRenameChange={handleRenameChange}
              onRenameCommit={commitRename}
              onRenameBlur={blurRename}
              onRenameCancel={cancelRename}
              compact={compact}
            />
          );
        })}
      </div>

      {/* Delete confirmation dialog */}
      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-semibold text-foreground">
              <AlertTriangle size={16} className="text-destructive" aria-hidden="true" />
              {deleteTarget?.descendantCount ? 'Delete session tree' : 'Delete session'}
            </DialogTitle>
            <DialogDescription className="text-[0.867rem] text-muted-foreground">
              {deleteTarget?.isRootAgent
                ? 'This will permanently delete this root session and any nested child sessions attached to it.'
                : deleteTarget?.descendantCount
                ? `This will permanently delete this session and ${deleteTarget.descendantCount} nested child session${deleteTarget.descendantCount === 1 ? '' : 's'}.`
                : 'This will permanently delete the session and archive its transcript.'}
            </DialogDescription>
            {deleteTarget?.error && (
              <p role="alert" className="text-[0.8rem] text-destructive break-words">{deleteTarget.error}</p>
            )}
          </DialogHeader>
          <div className="rounded-[3px] border border-border bg-background px-3 py-2">
            <p className="mb-0.5 text-[0.8rem] text-muted-foreground">Session</p>
            <p className="text-[0.867rem] text-foreground">{deleteTarget?.label}</p>
            <p className="mt-0.5 break-all font-mono text-[0.8rem] text-muted-foreground">{deleteTarget?.key}</p>
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              disabled={deleting}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting ? 'Deleting...' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove agent dialog: agents.delete, keeping the files or moving them to the Trash */}
      <Dialog open={!!removeTarget} onOpenChange={(open) => !open && !removing && setRemoveTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-semibold text-foreground">
              <AlertTriangle size={16} className="text-destructive" aria-hidden="true" />
              Remove agent
            </DialogTitle>
            <DialogDescription className="text-[0.867rem] text-muted-foreground">
              Remove {removeTarget?.label} from OpenClaw. Its cron jobs and sessions go with it.
            </DialogDescription>
            {removeTarget?.info && (
              <p className="break-all font-mono text-[0.8rem] text-muted-foreground">{removeTarget.info.path}</p>
            )}
            {/* The gateway counts configured agents; the tree only shows the ones with a session. */}
            {removeTarget?.info?.isOnlyAgent && (
              <p className="text-[0.8rem] text-foreground">The only agent cannot be removed: OpenClaw needs at least one.</p>
            )}
            {removeTarget?.error && (
              <p role="alert" className="text-[0.8rem] text-destructive break-words">{removeTarget.error}</p>
            )}
          </DialogHeader>
          <fieldset className="m-0 min-w-0 border-0 p-0" disabled={removing}>
            <legend className="sr-only">What happens to its files</legend>
            {REMOVE_MODES.map((mode, index) => (
              <label
                key={mode.value}
                className={cn('flex cursor-pointer items-start gap-3 py-2.5', index > 0 && 'border-t border-border')}
              >
                <input
                  type="radio"
                  name="remove-agent-mode"
                  value={mode.value}
                  checked={removeMode === mode.value}
                  onChange={() => setRemoveMode(mode.value)}
                  className="mt-[3px] shrink-0 accent-primary"
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[0.867rem] font-semibold text-foreground">{mode.label}</span>
                  <span className="text-[0.8rem] text-muted-foreground">{removeModeHint(mode.value, removeTarget?.info)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setRemoveTarget(null)}
              disabled={removing}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleRemoveAgent}
              disabled={removing || Boolean(removeTarget?.info?.isOnlyAgent)}
            >
              {removing ? 'Removing...' : 'Remove agent'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Session creation dialog */}
      <HideRowsDialog
        open={hideOpen}
        onOpenChange={setHideOpen}
        channels={channelOptions}
        crons={cronOptions}
        hidden={hidden}
        onChange={setHidden}
      />

      {onSpawn && (
        <SpawnAgentDialog
          open={spawnOpen}
          onOpenChange={setSpawnOpen}
          onSpawn={onSpawn}
        />
      )}
    </div>
  );
}
