import { Fragment, useRef, useEffect, useLayoutEffect, useMemo, useState, useCallback, type ComponentProps, type KeyboardEvent } from 'react';
import type { Session } from '@/types';
import { getSessionKey } from '@/types';
import type { AgentRemovalInfo, RemoveAgentOpts, SpawnSessionOpts } from '@/contexts/SessionContext';
import { cn } from '@/lib/utils';
import { agentKeyLetters } from '@/lib/agentKeys';
import { DEFAULT_CONTEXT_LIMIT } from '@/lib/constants';
import { useKnownModel } from '@/lib/knownModels';
import { shortModelName } from '@/lib/modelLabels';
import { useFreshPress } from '@/hooks/useFreshPress';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useFleetThings, type FleetThing } from '@/features/attention/boardFleet';
import { useAskedQuestions, useQuestionsContext } from '@/features/questions/QuestionsContext';
import { PanelLead, PanelScroll } from '@/features/workspace/panel/PanelParts';
import { useChanges, usePanel, usePanelLoad } from '@/features/workspace/panel/panelContext';
import { PANEL_WORDS } from '@/features/workspace/panel/panelLoad';
import { chatsInReview, usePanelSignals } from '@/features/workspace/panel/signals';
import { useKept } from '@/features/workspace/panel/useKept';
import { showEverything, useSidePanelState } from '@/features/workspace/sidePanelState';
import { buildAgentSidebarTree, buildSessionTree, defaultSessionExpanded, flattenTree, getSessionType, type TreeNode } from './sessionTree';
import { isSessionLive, lastRunEnd, runStart } from '@/lib/paneState';
import { sessionActivity, sessionFailureKey } from '@/features/attention/failureKeys';
import { useSeen } from '@/features/attention/useSeen';
import { getAgentDisplayName, getRootAgentId, getSessionDisplayLabel, isTopLevelAgentSessionKey } from './sessionKeys';
import type { ReplyMarker } from './replyMarkers';
import { fleetRows, type FleetRows } from './fleetRows';
import { onlyThese } from './onlyThese';
import { ThingRow } from './ThingRow';
import { QuickQuestion } from './QuickQuestion';
import { quickQuestions } from './quickAnswer';
import { foldedNote, rowNote, type RowNote } from './rowNote';
import { SessionNode } from './SessionNode';
import './agents-list.css';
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
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useGatewayLacks, useSubagentSpawnAbsent } from '@/lib/gatewayMethods';
import { ArrowDownToLine, Eye, EyeOff, Plus } from 'lucide-react';
import { SpawnAgentDialog } from './SpawnAgentDialog';
import { isUndeletableSessionKey } from './sessionDeletion';
import { usePinnedSessions } from './pinnedSessions';
import { anythingHidden, chatChannelOf, pruneHiddenRows, useHiddenRows } from './hiddenRows';
import { OldSubagentsDialog, type OldSubagentsDialogProps } from './OldSubagentsDialog';
import { oldSubagents, type SubagentAge } from './oldSubagents';
import { HideRowsDialog, type CronRowOption } from './HideRowsDialog';

interface SessionListProps {
  sessions: Session[];
  currentSession: string;
  busyState: Record<string, boolean>;
  agentStatus?: Record<string, GranularAgentState>;
  /** When the run of the open chat began, before the gateway's list says so. */
  currentRunStartedAt?: number | null;
  /** Tokens each session has written in its current run, added to its total while it writes. */
  streamedTokens?: Record<string, number>;
  unreadSessions?: Record<string, boolean>;
  replyMarkers?: ReadonlyMap<string, ReplyMarker | undefined>;
  onMarkRead?: (key: string) => void;
  nextUnread?: string;
  /** Sessions whose agent waits on an ask_user answer. */
  awaitingSessions?: Record<string, boolean>;
  onSelect: (key: string) => void;
  /** Called when a row is about to be chosen (pointer on it, focus), so its room can start loading. */
  onPrefetch?: (key: string) => void;
  /** Reads the list again after a read failed. The list follows the gateway's events by itself. */
  onRetry?: () => void;
  onDelete?: (sessionKey: string) => Promise<void>;
  /** Deletes many chats together (see SessionContext.deleteSessions). */
  onDeleteMany?: OldSubagentsDialogProps['onDelete'];
  /** Removes a top-level agent through agents.delete; offered on top-level agent rows when given. */
  onRemoveAgent?: (agentId: string, opts: RemoveAgentOpts) => Promise<void>;
  /** Looks up the agent's workspace for the remove dialog, which shows it and what Trash will do with it. */
  getAgentRemovalInfo?: (agentId: string) => Promise<AgentRemovalInfo | null>;
  onSpawn?: (opts: SpawnSessionOpts) => Promise<void | boolean>;
  onRename?: (sessionKey: string, label: string) => Promise<void>;
  onAbort?: (sessionKey: string) => Promise<void>;
  /** Opens an agent's models and efforts. */
  onOpenModels?: (agentId: string) => void;
  /** Open what a count counts and what has no chat in the list. */
  onOpenCron?: (cronId: string) => void;
  onOpenTask?: (taskId: string) => void;
  /** The gateway has answered with a list, even an empty one. */
  isReady?: boolean;
  /** Why the last read of the list failed. */
  loadError?: string | null;
  /** The rows are from before the line dropped; the gateway has not listed them again yet. */
  isStale?: boolean;
  agentName?: string;
  /** The list in the panel under the top bar of a phone or a narrow window. */
  compact?: boolean;
}

const NO_KEYS: ReadonlySet<string> = new Set();
/** More chats than this below another chat start folded. An agent's own chats always show. */
const MANY_BELOW = 5;

/** The model of an agent, in as few words as tell it apart. */
function modelRefOf(session: Session): string {
  if (!session.model) return '';
  return session.model.includes('/') || !session.modelProvider ? session.model : `${session.modelProvider}/${session.model}`;
}

/** What a row is called: an agent by its own name, a chat by its title. */
function rowLabel(session: Session, agentName: string): string {
  const key = getSessionKey(session);
  return isTopLevelAgentSessionKey(key)
    ? getAgentDisplayName(session, getRootAgentId(key) ?? '', agentName)
    : getSessionDisplayLabel(session, agentName);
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

/**
 * The Agents tab: every agent with its chats below it. Each row says the one thing it has to say,
 * so the list can be read without opening anything, and a simple question is answered in it.
 */
export function SessionList({
  sessions, currentSession, busyState, agentStatus, currentRunStartedAt, streamedTokens, unreadSessions, replyMarkers, onMarkRead, nextUnread, awaitingSessions,
  onSelect, onPrefetch, onRetry, onDelete: onDeleteProp, onDeleteMany: onDeleteManyProp, onRemoveAgent: onRemoveAgentProp, getAgentRemovalInfo, onSpawn: onSpawnProp, onRename: onRenameProp,
  onAbort, onOpenModels, onOpenCron, onOpenTask, isReady = true, loadError, isStale = false, agentName = 'Agent', compact = false,
}: SessionListProps) {
  const { lost } = usePanel();
  const cut = lost.since !== null;
  const { only } = useSidePanelState();
  const touch = useMediaQuery('(pointer: coarse)');
  const menu = compact || touch;
  const changes = useChanges();
  const load = usePanelLoad({ words: PANEL_WORDS.agents, known: isReady || sessions.length > 0, error: loadError, retry: onRetry });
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
  const onDeleteMany = deleteAbsent ? undefined : onDeleteManyProp;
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
  /** Whose old subagents are to be deleted: null for everybody's, undefined while nobody asked. */
  const [clearing, setClearing] = useState<string | null | undefined>(undefined);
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

  // A field that closes on Enter or Escape gives the focus back to its row. Pressing elsewhere closes it too, and there the focus stays.
  const list = useRef<HTMLDivElement>(null);
  useFreshPress(list);
  const focusRow = useCallback((...keys: (string | undefined)[]) => {
    const found = [...(list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
    const row = keys.map((key) => found.find((candidate) => candidate.dataset.row === key)).find(Boolean) ?? found[0];
    row?.focus();
  }, []);
  const renamed = useRef<string | null>(null);
  const leftByPress = useRef(false);
  useLayoutEffect(() => {
    if (renamingKey) {
      renamed.current = renamingKey;
      leftByPress.current = false;
      return;
    }
    const key = renamed.current;
    renamed.current = null;
    if (key && !leftByPress.current && document.activeElement === document.body) focusRow(key);
  }, [renamingKey, focusRow]);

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
    if (edit && !edit.saving) leftByPress.current = true;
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
  const largeBranches = useMemo(() => new Set(flattenAll(visibleTree)
    .filter(node => node.depth > 0 && node.children.length > MANY_BELOW)
    .map(node => node.key)), [visibleTree]);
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

  /** Where a thing without a row of its own opens: its cron, its task, or its chat. */
  const opens = ({ open }: FleetThing): (() => void) | undefined => {
    if (open?.type === 'cron' && onOpenCron) return () => onOpenCron(open.id);
    if (open?.type === 'task' && onOpenTask) return () => onOpenTask(open.id);
    return open?.type === 'session' ? () => onSelect(open.key) : undefined;
  };

  // What each chat has to say. Without a connection every note stands as it was when the line went.
  const signals = usePanelSignals();
  const { seen } = useSeen({ active: false });
  const listed = useMemo(() => new Set(sessions.map(getSessionKey)), [sessions]);
  const reviews = useMemo(() => chatsInReview(signals, (key) => listed.has(key)), [signals, listed]);
  const approvals = useMemo(() => (signals.approvals ? new Set(signals.approvals) : NO_KEYS), [signals.approvals]);
  const live = useMemo(() => {
    const now = Date.now();
    const notes = new Map<string, RowNote | null>();
    const working = new Set<string>();
    for (const session of sessions) {
      const key = getSessionKey(session);
      const type = getSessionType(key);
      const status = type === 'cron' || type === 'cron-run' ? undefined : agentStatus;
      const grows = type === 'subagent' && growingSessions[key] && !status?.[key];
      const works = isSessionLive(session, busyState, status) || (grows && !unreadSessions?.[key]);
      const end = works ? null : lastRunEnd(session, busyState, status);
      // What was seen, on the Desk or in the chat, is no news here either
      const failed = Boolean(end?.failed) && !seen.has(sessionFailureKey(key, { at: end?.at ?? sessionActivity(session), startedAt: end?.startedAt }));
      if (works) working.add(key);
      notes.set(key, rowNote({
        failed: failed ? { at: end?.at } : null,
        asks: awaitingSessions?.[key],
        approves: approvals.has(key),
        works: works ? { since: runStart(session) ?? (key === currentSession ? currentRunStartedAt ?? undefined : undefined) } : null,
        reviews: reviews.has(key),
        replied: unreadSessions?.[key],
      }, now));
    }
    return { notes, working };
  }, [sessions, agentStatus, busyState, unreadSessions, awaitingSessions, approvals, reviews, growingSessions, currentSession, currentRunStartedAt, seen]);
  const { notes, working } = useKept(live, cut);

  // The things the count counts, all of them and nothing else. Until the board was read the top bar
  // counts agents, and the list shows the chats of those: one that failed counts as failed only.
  const things = useFleetThings();
  const filtered = useMemo<FleetRows | null>(() => {
    if (!only) return null;
    const says = (key: string) => notes.get(key)?.kind === (only === 'failed' ? 'failed' : 'works');
    if (things) return fleetRows(tree, things[only], says);
    const failedAgents = new Set([...notes].flatMap(([key, note]) => (note?.kind === 'failed' ? [getRootAgentId(key)] : [])));
    return { ...onlyThese(tree, (key) => says(key) && (only === 'failed' || !failedAgents.has(getRootAgentId(key)))), after: new Map(), rest: [] };
  }, [only, things, tree, notes]);
  const rows = useMemo(
    () => filtered?.rows ?? flattenTree(visibleTree, effectiveExpandedState),
    [filtered, visibleTree, effectiveExpandedState],
  );

  // A question that is simple enough is answered under its row, unless its chat is the open one
  const questions = useQuestionsContext();
  const open = useAskedQuestions()?.prompts;
  const canAnswer = questions !== null && questions.canResolve !== false;
  const quick = useMemo(
    () => (open && canAnswer ? quickQuestions({ prompts: open }, (key) => listed.has(key)) : null),
    [open, canAnswer, listed],
  );
  const asked = useKept(quick, cut);

  // Letters come from every agent in the list, so none changes its letters when others are hidden
  const agentNames = useMemo(() => tree.flatMap((root) => {
    const id = getRootAgentId(root.key);
    return id ? [{ id, name: rowLabel(root.session, agentName) }] : [];
  }), [tree, agentName]);
  const letters = useMemo(() => agentKeyLetters(agentNames), [agentNames]);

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

  // The buttons of a row are only there while it has the focus, so the row itself takes it back. After a
  // delete that row is gone, and the one that stood below takes its place, else the one above.
  const besideTarget = useRef<(string | undefined)[]>([]);
  const noteBeside = useCallback((key: string) => {
    const keys = [...(list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].map((row) => row.dataset.row);
    const at = keys.indexOf(key);
    besideTarget.current = [key, ...keys.slice(at + 1), ...keys.slice(0, Math.max(0, at)).reverse()];
  }, []);
  const backToRow = useCallback((event: Event) => {
    event.preventDefault();
    focusRow(...besideTarget.current);
  }, [focusRow]);

  const handleSetDeleteTarget = useCallback((key: string, label: string) => {
    const currentDelete = onDeleteRef.current;
    if (!currentDelete) return;
    noteBeside(key);
    const targetNode = findNodeByKey(treeRef.current, key);
    setDeleteTarget({
      remove: currentDelete,
      key,
      label,
      descendantCount: targetNode ? countDescendants(targetNode) : 0,
      isRootAgent: isTopLevelAgentSessionKey(key),
    });
  }, [noteBeside]);

  const handleSetRemoveTarget = useCallback((key: string, label: string) => {
    const agentId = getRootAgentId(key);
    if (!agentId) return;
    noteBeside(key);
    setRemoveMode('keep');
    setRemoveTarget({ agentId, label });
    const lookupRemovalInfo = getAgentRemovalInfoRef.current;
    if (!lookupRemovalInfo) return;
    void lookupRemovalInfo(agentId).then((info) => {
      if (!info) return;
      // The dialog may have closed, or opened for another agent, while the lookup ran.
      setRemoveTarget((target) => (target && target.agentId === agentId ? { ...target, info } : target));
    });
  }, [noteBeside]);

  // What asks, waits for an OK or is to be reviewed must not go
  const waitingKeys = useMemo(
    () => new Set([...Object.keys(awaitingSessions ?? {}).filter((key) => awaitingSessions?.[key]), ...approvals, ...reviews]),
    [awaitingSessions, approvals, reviews],
  );
  const findOld = useCallback((agentId: string | null, age: SubagentAge) => oldSubagents(tree, {
    agentId, age, now: Date.now(), open: currentSession, pinned: pinnedKeys, working, waiting: waitingKeys,
  }), [tree, currentSession, pinnedKeys, working, waitingKeys]);
  /** The agents with a subagent old enough to go. */
  const withOld = useMemo(() => new Set(onDeleteMany ? tree.flatMap((root) => {
    const id = getRootAgentId(root.key);
    return id && findOld(id, 'hour').go.length > 0 ? [id] : [];
  }) : []), [onDeleteMany, tree, findOld]);
  const hideButton = useRef<HTMLButtonElement>(null);
  const backToHide = useCallback((event: Event) => {
    event.preventDefault();
    hideButton.current?.focus();
  }, []);
  const clearSubagents = useCallback((agentId: string) => {
    noteBeside(`agent:${agentId}:main`);
    setClearing(agentId);
  }, [noteBeside]);

  const handleAbortSession = useCallback((key: string) => {
    void onAbortRef.current?.(key);
  }, []);

  // The button goes with what it undoes, so the open chat's row takes the focus
  const showedAll = useRef(false);
  const showAll = useCallback(() => {
    showedAll.current = true;
    showEverything();
  }, []);
  useLayoutEffect(() => {
    if (only || !showedAll.current) return;
    showedAll.current = false;
    focusRow(currentSession);
  }, [only, focusRow, currentSession]);

  // Up and Down go from row to row, Left and Right fold and unfold
  const handleKeys = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLElement)) return;
    const row = event.target.matches('input') ? null : event.target.closest('.agents-row')?.querySelector<HTMLElement>('[data-row]');
    if (!row) return;
    const all = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-row]'));
    const at = all.indexOf(row);
    const next = event.key === 'ArrowDown' ? all[at + 1]
      : event.key === 'ArrowUp' ? all[at - 1]
      : event.key === 'Home' ? all[0]
      : event.key === 'End' ? all[all.length - 1]
      : undefined;
    if (next) {
      event.preventDefault();
      next.focus();
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const fold = row.closest('.agents-row')?.querySelector<HTMLElement>('.row-fold');
    if (fold?.getAttribute('aria-expanded') !== String(event.key === 'ArrowLeft')) return;
    event.preventDefault();
    fold.click();
  }, []);

  return (
    <>
      <PanelScroll ref={list} className="agents-list" onKeyDown={handleKeys}>
        <PanelLead
          load={load}
          title={tree.length === 0 ? 'No agents yet' : undefined}
          note={tree.length === 0 && onSpawn ? 'Make the first one below. Its chats stand here under its name.' : undefined}
        />
        {only && load.readable && (
          <div className="flex items-baseline gap-[0.8rem] px-[1.3333rem] pt-[0.5333rem] pb-[0.8rem]" role="status">
            <span className="type-small">
              {filtered?.matches
                ? `Only what ${only === 'failed' ? 'failed' : 'is working'}`
                : only === 'failed' ? 'Nothing failed' : 'Nobody is working'}
            </span>
            <span className="type-small"><WordButton onClick={showAll}>Show all</WordButton></span>
          </div>
        )}
        {rows.map((node, index) => {
          const sessionKey = node.key;
          const isRootAgent = isTopLevelAgentSessionKey(sessionKey);
          const agentId = getRootAgentId(sessionKey);
          const isActive = sessionKey === currentSession;
          const isExpanded = filtered ? true : effectiveExpandedState[sessionKey] ?? node.isExpanded;
          const folded = !filtered && !isExpanded && node.children.length > 0;
          const ownNote = notes.get(sessionKey) ?? null;
          const inside = folded && !ownNote ? foldedNote(flattenAll(node.children).map((child) => notes.get(child.key) ?? null)) : null;
          const type = getSessionType(sessionKey);
          const label = rowLabel(node.session, agentName);
          // A top-level agent leaves through agents.delete; every other row keeps its session Delete.
          const isRemovableAgent = isRootAgent && Boolean(onRemoveAgent);
          const rowDelete = isRemovableAgent
            ? handleSetRemoveTarget
            : onDelete && !isUndeletableSessionKey(sessionKey) ? handleSetDeleteTarget : undefined;
          const prompt = isActive ? undefined : asked?.get(sessionKey);

          return (
            <Fragment key={sessionKey}>
              {node.depth === 0 && index > 0 && <div className="agents-rule" />}
              <AgentRow
                node={node}
                isActive={isActive}
                note={ownNote ?? inside}
                noteIsFolded={inside !== null}
                running={working.has(sessionKey)}
                label={label}
                agentId={isRootAgent ? agentId : null}
                letters={agentId ? letters.get(agentId) : undefined}
                isExpanded={isExpanded}
                childCount={filtered ? 0 : node.children.length}
                isUnread={unreadSessions?.[sessionKey] ?? false}
                isPinned={pinnedKeys.has(sessionKey)}
                isRenaming={renamingKey === sessionKey}
                renameValue={renameValue}
                renameError={renamingKey === sessionKey ? renameError : null}
                renameInputRef={renameInputRef}
                granularStatus={type === 'cron' || type === 'cron-run' ? undefined : agentStatus?.[sessionKey]}
                preview={replyMarkers?.get(sessionKey)?.preview}
                // The writing agent's own count moves between two totals, but it is no total by itself
                activityTokens={(node.session.totalTokens ?? 0) + (streamedTokens?.[sessionKey] ?? 0)}
                onSelect={onSelect}
                onPrefetch={onPrefetch}
                onToggleExpand={handleToggleExpand}
                onMarkRead={onMarkRead}
                onDelete={rowDelete}
                deleteLabel={isRemovableAgent ? 'Remove agent' : undefined}
                onStartRename={onRename ? startRename : undefined}
                onTogglePin={togglePin}
                onOpenModels={onOpenModels}
                onClearSubagents={isRootAgent && agentId && withOld.has(agentId) ? clearSubagents : undefined}
                onAbort={isActive && onAbort ? handleAbortSession : undefined}
                onRenameChange={handleRenameChange}
                onRenameCommit={commitRename}
                onRenameBlur={blurRename}
                onRenameCancel={cancelRename}
                menu={menu}
              />
              {only && filtered?.after.get(sessionKey)?.map((thing) => (
                <ThingRow key={thing.key} thing={thing} kind={only} onOpen={opens(thing)} />
              ))}
              {prompt && questions && (
                <QuickQuestion
                  prompt={prompt}
                  questions={questions}
                  agentName={getAgentDisplayName(tree.find((root) => getRootAgentId(root.key) === agentId)?.session, agentId ?? '', agentName)}
                  level={Math.max(0, Math.min(node.depth, 5) - 1)}
                />
              )}
            </Fragment>
          );
        })}
        {only && filtered && filtered.rest.length > 0 && (
          <>
            {rows.length > 0 && <div className="agents-rule" />}
            {filtered.rest.map((thing) => <ThingRow key={thing.key} thing={thing} kind={only} onOpen={opens(thing)} />)}
          </>
        )}
        {load.readable && !filtered && (
          <>
            {rows.length > 0 && <div className="agents-rule" />}
            <div className="agents-foot">
              {onSpawn ? (
                <button type="button" className="new-agent focus-inside" {...changes} onClick={() => setSpawnOpen(true)}>
                  <span className="agent-key" data-state="off" data-dashed="" aria-hidden="true"><Plus /></span>
                  New agent
                </button>
              ) : <span className="flex-1" />}
              {nextUnread && (
                <ToolButton icon={ArrowDownToLine} label="Next unread reply" title="Next unread reply (Alt + ↓)" onClick={() => onSelect(nextUnread)} />
              )}
              <ToolButton
                ref={hideButton}
                icon={anythingHidden(hidden) ? EyeOff : Eye}
                label="Hide crons and subagents"
                title={hiddenCount > 0 ? `${hiddenCount} hidden. Choose what to hide` : 'Hide crons and subagents'}
                pressed={anythingHidden(hidden)}
                onClick={() => setHideOpen(true)}
              />
            </div>
          </>
        )}
      </PanelScroll>

      {clearing !== undefined && onDeleteMany && (
        <OldSubagentsDialog
          agentId={clearing}
          agents={agentNames}
          find={findOld}
          nameOf={(session) => rowLabel(session, agentName)}
          onDelete={onDeleteMany}
          onClose={() => setClearing(undefined)}
          onCloseAutoFocus={clearing === null ? backToHide : backToRow}
        />
      )}

      {/* Delete confirmation dialog */}
      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}>
        <DialogContent className="max-w-md" onCloseAutoFocus={backToRow}>
          <DialogHeader>
            <DialogTitle>{deleteTarget?.descendantCount ? 'Delete session tree' : 'Delete session'}</DialogTitle>
            <DialogDescription>
              {deleteTarget?.isRootAgent
                ? 'This will permanently delete this root session and any nested child sessions attached to it.'
                : deleteTarget?.descendantCount
                ? `This will permanently delete this session and ${deleteTarget.descendantCount} nested child session${deleteTarget.descendantCount === 1 ? '' : 's'}.`
                : 'This will permanently delete the session and archive its transcript.'}
            </DialogDescription>
            {deleteTarget?.error && (
              <p role="alert" className="type-small text-red-text break-words">{deleteTarget.error}</p>
            )}
          </DialogHeader>
          <div className="border-y border-border py-[0.6667rem]">
            <p className="type-card [overflow-wrap:anywhere]">{deleteTarget?.label}</p>
            <p className="type-mono break-all">{deleteTarget?.key}</p>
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
              variant="danger"
              onClick={handleDelete}
              busy={deleting}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove agent dialog: agents.delete, keeping the files or moving them to the Trash */}
      <Dialog open={!!removeTarget} onOpenChange={(open) => !open && !removing && setRemoveTarget(null)}>
        <DialogContent className="max-w-md" onCloseAutoFocus={backToRow}>
          <DialogHeader>
            <DialogTitle>Remove agent</DialogTitle>
            <DialogDescription>
              Remove {removeTarget?.label} from OpenClaw. Its cron jobs and sessions go with it.
            </DialogDescription>
            {removeTarget?.info && (
              <p className="type-mono break-all">{removeTarget.info.path}</p>
            )}
            {/* The gateway counts configured agents; the tree only shows the ones with a session. */}
            {removeTarget?.info?.isOnlyAgent && (
              <p className="type-small text-foreground">The only agent cannot be removed: OpenClaw needs at least one.</p>
            )}
            {removeTarget?.error && (
              <p role="alert" className="type-small text-red-text break-words">{removeTarget.error}</p>
            )}
          </DialogHeader>
          <fieldset className="m-0 min-w-0 border-0 p-0" disabled={removing}>
            <legend className="sr-only">What happens to its files</legend>
            {REMOVE_MODES.map((mode, index) => (
              <label
                key={mode.value}
                className={cn('flex cursor-pointer items-start gap-[0.8rem] py-[0.6667rem]', index > 0 && 'border-t border-border')}
              >
                <input
                  type="radio"
                  name="remove-agent-mode"
                  value={mode.value}
                  checked={removeMode === mode.value}
                  onChange={() => setRemoveMode(mode.value)}
                  className="mt-[0.2667rem] shrink-0 accent-primary"
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="type-text text-heading">{mode.label}</span>
                  <span className="type-small">{removeModeHint(mode.value, removeTarget?.info)}</span>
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
              variant="danger"
              onClick={handleRemoveAgent}
              busy={removing}
              disabled={Boolean(removeTarget?.info?.isOnlyAgent)}
            >
              Remove agent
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
        onDeleteOld={withOld.size > 0 ? () => { setHideOpen(false); setClearing(null); } : undefined}
      />

      {onSpawn && (
        <SpawnAgentDialog
          open={spawnOpen}
          onOpenChange={setSpawnOpen}
          onSpawn={onSpawn}
        />
      )}
    </>
  );
}

/** A row with the model of its agent in words, which only an agent's row shows. */
function AgentRow({ agentId, letters, ...row }: Omit<ComponentProps<typeof SessionNode>, 'agent'> & { agentId: string | null; letters?: string }) {
  const ref = agentId ? modelRefOf(row.node.session) : '';
  const known = useKnownModel(ref || null);
  const model = ref ? shortModelName(ref, known) : '';
  const agent = useMemo(() => (agentId ? { id: agentId, letters: letters ?? '', model } : undefined), [agentId, letters, model]);
  return <SessionNode {...row} agent={agent} />;
}
