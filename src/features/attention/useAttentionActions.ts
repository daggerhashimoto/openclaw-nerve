/**
 * The actions an Attention item offers and the requests behind them. These are the only writes
 * the brief makes; the polling hook stays read-only. Request shapes match useKanban,
 * useProposals and useCrons for the same endpoints.
 */

import { useCallback, useState, useSyncExternalStore } from 'react';
import { resolveApproval, type ApprovalDecision } from './execApprovals';
import type { DeferredActions, Done, PendingAction } from './deferredActions';
import { useComposerField } from './triage';
import type { AttentionItem } from './types';

export type ActionId =
  | 'approve'
  | 'request-changes'
  | 'approve-proposal'
  | 'reject-proposal'
  | 'retry'
  | 'stop'
  | 'run-cron'
  | 'pause-cron'
  | 'allow-once'
  | 'allow-always'
  | 'deny'
  /** Parks the item on the board's Later list; never one of an item's own actions. */
  | 'later'
  /** Skips an `ask_user` prompt, or answers it; both go through the questions API, not postAction. */
  | 'skip-question'
  | 'answer-question'
  /** Takes a failure off the board until it fails again. */
  | 'mark-seen';

interface ActionCopy {
  label: string;
  pending: string;
  done: string;
  /** Lower case, for "Could not approve: ...". */
  verb: string;
}

export const ACTION_COPY: Record<ActionId, ActionCopy> = {
  approve: { label: 'Approve', pending: 'Approving', done: 'Approved', verb: 'approve' },
  'request-changes': { label: 'Send back', pending: 'Sending back', done: 'Sent back', verb: 'send back' },
  'approve-proposal': { label: 'Approve', pending: 'Approving', done: 'Approved', verb: 'approve' },
  'reject-proposal': { label: 'Reject', pending: 'Rejecting', done: 'Rejected', verb: 'reject' },
  retry: { label: 'Retry', pending: 'Retrying', done: 'Started', verb: 'retry' },
  stop: { label: 'Stop', pending: 'Stopping', done: 'Stopped', verb: 'stop' },
  'run-cron': { label: 'Run now', pending: 'Starting', done: 'Started', verb: 'run' },
  'pause-cron': { label: 'Pause', pending: 'Pausing', done: 'Paused', verb: 'pause' },
  'allow-once': { label: 'Allow once', pending: 'Allowing', done: 'Allowed', verb: 'allow' },
  'allow-always': { label: 'Always allow', pending: 'Allowing', done: 'Always allowed', verb: 'always allow' },
  deny: { label: 'Deny', pending: 'Denying', done: 'Denied', verb: 'deny' },
  later: { label: 'Later', pending: 'Setting Later', done: 'Later', verb: 'set Later' },
  'skip-question': { label: 'Skip', pending: 'Skipping', done: 'Skipped', verb: 'skip' },
  'answer-question': { label: 'Submit answer', pending: 'Sending', done: 'Answered', verb: 'answer' },
  'mark-seen': { label: 'Mark seen', pending: 'Marking', done: 'Seen', verb: 'mark as seen' },
};

/** The board's keyboard shortcut for each action, shown as a faint keycap on desktop. */
export const KEY_FOR_ACTION: Partial<Record<ActionId, string>> = {
  approve: 'a',
  'approve-proposal': 'a',
  'allow-once': 'a',
  retry: 'a',
  'run-cron': 'a',
  'reject-proposal': 'x',
  deny: 'x',
  'request-changes': 'c',
  'pause-cron': 'p',
  stop: 's',
  later: 'h',
};

/** Actions that go over the socket to the gateway. The others are requests to Nerve's own server. */
const OVER_THE_SOCKET: ReadonlySet<ActionId> = new Set(['allow-once', 'allow-always', 'deny', 'skip-question', 'answer-question']);

/** Whether an action can go out at the moment. Over a line that is down it would only be lost. */
export function canGoOut(action: ActionId, { connected, online }: { connected: boolean; online: boolean }): boolean {
  return OVER_THE_SOCKET.has(action) ? connected : online;
}

const APPROVAL_DECISIONS: Partial<Record<ActionId, ApprovalDecision>> = {
  'allow-once': 'allow-once',
  'allow-always': 'allow-always',
  deny: 'deny',
};

export interface ItemActionSet {
  primary: ActionId | null;
  secondary: ActionId | null;
  /** Further choices, shown only where the item opens in full (an approval's Allow always). */
  more?: ActionId[];
}

const NONE: ItemActionSet = { primary: null, secondary: null };

/** What the operator can do to an item from the brief. Sessions and finishes have no actions yet. */
export function actionsFor(item: AttentionItem, kanbanEnabled: boolean): ItemActionSet {
  switch (item.kind) {
    case 'approval': {
      const decisions = item.detail.decisions ?? ['allow-once', 'deny'];
      return {
        primary: decisions.includes('allow-once') ? 'allow-once' : null,
        secondary: decisions.includes('deny') ? 'deny' : null,
        more: decisions.includes('allow-always') ? ['allow-always'] : [],
      };
    }
    case 'review':
      return kanbanEnabled ? { primary: 'approve', secondary: 'request-changes' } : NONE;
    case 'proposal':
      return kanbanEnabled ? { primary: 'approve-proposal', secondary: 'reject-proposal' } : NONE;
    case 'task-failed':
      return kanbanEnabled ? { primary: 'retry', secondary: null } : NONE;
    case 'task-running':
    case 'gone-quiet':
      return kanbanEnabled ? { primary: 'stop', secondary: null } : NONE;
    case 'cron-failed':
      // The brief only lists enabled crons, so Pause always disables.
      return { primary: 'run-cron', secondary: 'pause-cron' };
    default:
      return NONE;
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** A request the page may not outlive takes `keepalive`, so it still reaches the server. */
function postInit(body: unknown, keepalive: boolean): RequestInit {
  const init: RequestInit = body === undefined
    ? { method: 'POST' }
    : { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) };
  return keepalive ? { ...init, keepalive: true } : init;
}

/** The answer of the board to one request: the task as it is now, for the requests that return one. */
interface BoardAnswer {
  version?: number;
  status?: string;
  startError?: { details?: string };
}

const CHANGED = 'somebody changed the task meanwhile, so it was left as it is';

async function kanbanPost(url: string, body?: unknown, keepalive = false): Promise<BoardAnswer> {
  const res = await fetch(url, postInit(body, keepalive));
  const data = await res.json().catch(() => null) as (BoardAnswer & { details?: string; error?: string }) | null;
  if (!res.ok) throw new Error(data?.error === 'version_conflict' ? CHANGED : data?.details || data?.error || `HTTP ${res.status}`);
  return data ?? {};
}

function taskOf({ version, status }: BoardAnswer): Done | void {
  if (version !== undefined && status !== undefined) return { task: { version, status } };
}

async function cronPost(url: string, body?: unknown, keepalive = false): Promise<void> {
  const res = await fetch(url, postInit(body, keepalive));
  const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
  if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
}

/**
 * Back to its agent with a note. One request saves the note and starts the agent, so that a window that is
 * closed right after cannot leave the half of it. When only the start fails, the words say what is left.
 */
async function sendTaskBack(item: AttentionItem, note: string, keepalive: boolean): Promise<Done | void> {
  const { version } = item.detail;
  const returned = await kanbanPost(
    `/api/kanban/tasks/${encodeURIComponent(item.sourceId)}/reject`,
    { note, start: true, ...(version === undefined ? {} : { version }) },
    keepalive,
  );
  const { startError } = returned;
  return {
    ...taskOf(returned),
    ...(startError ? { text: `Sent back ‘${item.title}’, but its agent did not start: ${startError.details ?? 'the server gave no reason'}` } : {}),
  };
}

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/**
 * Sends one action to the item's source. Throws with the server's error text on failure.
 * `keepalive` is for a page being hidden or closed; approvals go over the socket, best effort.
 */
export async function postAction(
  item: AttentionItem,
  action: ActionId,
  note?: string,
  rpc?: Rpc,
  { keepalive = false }: { keepalive?: boolean } = {},
): Promise<Done | void> {
  const id = encodeURIComponent(item.sourceId);
  const trimmed = note?.trim();
  const decision = APPROVAL_DECISIONS[action];
  // An approval may expire during the Undo window, after its row left the queue.
  if (decision && item.deadline !== undefined && item.deadline <= Date.now()) {
    throw new Error('time ran out before it was sent');
  }
  if (decision) return resolveApproval(rpc, item.sourceId, decision);
  switch (action) {
    case 'approve': {
      // The version the card showed: a result sent back to review since is not approved unseen
      const version = item.detail.version;
      return taskOf(await kanbanPost(`/api/kanban/tasks/${id}/approve`, {
        ...(trimmed ? { note: trimmed } : {}),
        ...(version !== undefined ? { version } : {}),
      }, keepalive));
    }
    case 'request-changes':
      if (!trimmed) throw new Error('A note is required');
      return sendTaskBack(item, trimmed, keepalive);
    case 'approve-proposal':
      await kanbanPost(`/api/kanban/proposals/${id}/approve`, undefined, keepalive);
      return;
    case 'reject-proposal':
      await kanbanPost(`/api/kanban/proposals/${id}/reject`, trimmed ? { reason: trimmed } : {}, keepalive);
      return;
    case 'retry': {
      const { resultRunKey, version } = item.detail;
      if (resultRunKey) {
        await kanbanPost(`/api/kanban/tasks/${id}/retry-result`, { sessionKey: resultRunKey, version }, keepalive);
        return;
      }
      return taskOf(await kanbanPost(`/api/kanban/tasks/${id}/execute`, { version }, keepalive));
    }
    case 'stop':
      return taskOf(await kanbanPost(`/api/kanban/tasks/${id}/abort`, { expectedRunKey: item.detail.expectedRunKey }, keepalive));
    case 'run-cron':
      return cronPost(`/api/crons/${id}/run`, undefined, keepalive);
    case 'pause-cron':
      // The route reads `enabled` from the body and treats a missing body as enabling.
      return cronPost(`/api/crons/${id}/toggle`, { enabled: false }, keepalive);
    default:
      throw new Error('Unknown action');
  }
}

export interface ItemActionsState {
  /** The item's key, for keycap hints and the board's commands. */
  itemKey: string;
  actions: ItemActionSet;
  /** The action waiting in its undo window (or on its way), with the board's deferred sends. */
  pending: PendingAction | null;
  /** The action whose request is running. */
  busy: ActionId | null;
  /** The action that succeeded; its item leaves or changes on the next refresh. */
  done: ActionId | null;
  error: string | null;
  /** No request may start: one is running or one already succeeded. */
  locked: boolean;
  /** This action may not start. After Run now only Run now stays locked, so Pause still works. */
  isLocked: (action: ActionId) => boolean;
  /** Stop is waiting for its confirm. */
  confirming: boolean;
  setConfirming: (value: boolean) => void;
  /** The Request changes note field is open. */
  noteOpen: boolean;
  setNoteOpen: (value: boolean) => void;
  note: string;
  setNote: (value: string) => void;
  run: (action: ActionId) => Promise<void>;
  /** A click on an action: Stop asks to confirm, Request changes opens its note, the rest run. */
  begin: (action: ActionId) => void;
  labelOf: (action: ActionId) => string;
}

export interface AttentionActionsConfig {
  kanbanEnabled: boolean;
  /** Called after a request succeeds, to re-read the sources. */
  onDone: (item: AttentionItem, action: ActionId) => void;
  /** The gateway socket, for exec approval decisions. */
  rpc?: Rpc;
  /** The socket is up; approval decisions wait for it. */
  connected?: boolean;
  /** The browser has a network. */
  online?: boolean;
  /**
   * Deferred sends with undo. With it an action applies at once and its request waits for the
   * undo window; the store calls back when it is sent. Without it each action is sent at once.
   */
  deferred?: DeferredActions;
  /** An action entered its undo window; the board moves focus on and says so. */
  onCommit?: (item: AttentionItem, action: ActionId) => void;
}

const noSubscribe = () => () => {};

/**
 * Per-item action state. The caller keys its component by `item.key`, so a new item (or the
 * same task in a new state) starts clean. After a success the buttons stay locked until the
 * refreshed brief moves or drops the item, so a second click cannot race the poll. Run now is
 * the exception: the cron stays listed until its run reports, so only Run now stays locked.
 */
export function useItemActions(item: AttentionItem, config: AttentionActionsConfig | undefined): ItemActionsState {
  const [busy, setBusy] = useState<ActionId | null>(null);
  const [done, setDone] = useState<ActionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [localNoteOpen, setLocalNoteOpen] = useState(false);
  const [localNote, setLocalNote] = useState('');
  // Another item in the same place (an agent's line whose task run changed under it) starts clean:
  // a Stop confirmed for the old run must not reach the new one, nor its receipt or error show on it.
  const [itemKey, setItemKey] = useState(item.key);
  if (itemKey !== item.key) {
    setItemKey(item.key);
    setConfirming(false);
    setDone(null);
    setError(null);
  }
  // On the board the note is one of its composers: opening it closes any other, and the draft stays.
  const field = useComposerField(item.key, 'note');
  const deferred = config?.deferred;
  const subscribeItem = useCallback(
    (listener: () => void) => (deferred ? deferred.subscribeKey(item.key, listener) : () => {}),
    [deferred, item.key],
  );
  useSyncExternalStore(
    deferred ? subscribeItem : noSubscribe,
    () => {
      if (!deferred) return '';
      const p = deferred.pendingOf(item.key);
      const s = deferred.sentOf(item.key);
      const e = deferred.errorOf(item.key);
      return `${p ? `${p.id}:${p.status}:${p.action}` : ''}|${s ? `${s.action}:${s.at}` : ''}|${e ?? ''}`;
    },
  );
  const pending = deferred?.pendingOf(item.key) ?? null;
  // A sent action locks the item only for Run now: its cron stays failed under the same key until
  // the run reports. Any other key that comes back (a review resubmitted, a task run again) is a
  // new round and starts clean.
  const sentAction = deferred?.sentOf(item.key)?.action;
  const doneAction = done ?? (sentAction === 'run-cron' ? sentAction : null);
  const shownError = error ?? deferred?.errorOf(item.key) ?? null;

  const noteOpen = field ? field.open : localNoteOpen;
  const note = field ? field.draft : localNote;
  const setNote = field ? field.setDraft : setLocalNote;
  const setNoteOpen = (value: boolean) => {
    if (field) field.setOpen(value);
    else setLocalNoteOpen(value);
  };

  const actions = config ? actionsFor(item, config.kanbanEnabled) : NONE;
  // Run now leaves the cron failed until its run reports, so the item stays under the same key.
  const locked = busy !== null || pending !== null || (doneAction !== null && doneAction !== 'run-cron');
  // Approval decisions go over the socket, so they wait while it is down.
  const offline = item.kind === 'approval' && config?.connected === false;
  const isLocked = (action: ActionId) => locked || doneAction === action || offline;

  const clearError = () => {
    setError(null);
    deferred?.clearError(item.key);
  };

  const run = async (action: ActionId) => {
    if (isLocked(action) || !config) return;
    if (item.kind === 'approval' && item.deadline !== undefined && item.deadline <= Date.now()) {
      setError('This approval expired.');
      return;
    }
    const text = action === 'request-changes' ? note : undefined;
    if (deferred) {
      if (action === 'request-changes' && !note.trim()) return;
      clearError();
      if (!deferred.commit(item, action, text)) return;
      setConfirming(false);
      // The item turns into its receipt; the board moves focus on, so the note does not take it back.
      if (field) field.setOpen(false, undefined, false);
      else setLocalNoteOpen(false);
      if (action === 'request-changes') setNote('');
      config.onCommit?.(item, action);
      return;
    }
    setBusy(action);
    setError(null);
    try {
      await postAction(item, action, text, config.rpc);
      setDone(action);
      setConfirming(false);
      setNoteOpen(false);
      config.onDone(item, action);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(`Could not ${ACTION_COPY[action].verb}: ${message}`);
    } finally {
      setBusy(null);
    }
  };

  const begin = (action: ActionId) => {
    if (isLocked(action)) return;
    if (action === 'stop') {
      setConfirming(true);
    } else if (action === 'request-changes') {
      clearError();
      setNoteOpen(true);
    } else {
      void run(action);
    }
  };

  const labelOf = (action: ActionId) => {
    if (action === 'retry' && item.detail.resultRunKey) {
      if (busy === action) return 'Fetching result';
      return doneAction === action ? 'Result recovered' : 'Retry result';
    }
    const copy = ACTION_COPY[action];
    if (busy === action) return copy.pending;
    if (doneAction === action) return copy.done;
    return copy.label;
  };

  return {
    itemKey: item.key,
    actions,
    pending,
    busy,
    done: doneAction,
    error: shownError,
    locked,
    isLocked,
    confirming,
    setConfirming,
    noteOpen,
    setNoteOpen,
    note,
    setNote,
    run,
    begin,
    labelOf,
  };
}
