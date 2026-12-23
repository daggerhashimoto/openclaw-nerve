/**
 * Deferred sends with undo. An action applies on screen at once and its request goes out only
 * when the undo window closes, so the operator can take it back. A hidden or unloading page
 * sends everything still waiting at once (keepalive), so nothing the operator did is lost.
 *
 * A plain store read with useSyncExternalStore, like the inline replies store: the item a
 * receipt stands for can unmount and come back (row, plate, receipt), so the pending entry,
 * its error and the handled list live here, not in the item's own state.
 *
 * An answer to a question waits here as well, unless the question is about to run out
 * ({@link LAST_MOMENT_MS}): then it goes out at once, because it could not be sent any more after the wait.
 *
 * Later goes through here too (its choice rides along as `later`), and so does a folded group's
 * Approve all: one entry with one receipt ("Approved 6 from Forge") holds every item in it, its
 * window is longer by 2s per item (at most 20s; see {@link batchUndoWindowMs}), each item is
 * sent on its own when the window closes, and an item whose request fails comes back with its
 * error while the rest stay handled.
 */

import { useEffect, useState } from 'react';
import { ACTION_COPY, type ActionId } from './useAttentionActions';
import type { LaterRequest } from './later';
import type { AttentionItem } from './types';

/** How long an action waits for Undo before its request is sent. */
export const UNDO_WINDOW_MS = 6000;
/** With less than this left of a question, its answer does not wait for Undo. */
export const LAST_MOMENT_MS = 30_000;
/** A group's window grows by this much per item it holds... */
export const BATCH_UNDO_PER_ITEM_MS = 2000;
/** ...up to this. */
export const BATCH_UNDO_MAX_MS = 20_000;

/**
 * The undo window for a group's Approve all: the single window plus 2s per item, at most 20s,
 * so "Approved 6 from Forge" waits 18s for a second look. Single actions keep the 6s window.
 */
export function batchUndoWindowMs(count: number, windowMs = UNDO_WINDOW_MS): number {
  return Math.max(windowMs, Math.min(BATCH_UNDO_MAX_MS, windowMs + BATCH_UNDO_PER_ITEM_MS * count));
}

export interface PendingAction {
  id: number;
  key: string;
  item: AttentionItem;
  action: ActionId;
  note?: string;
  createdAt: number;
  /** When the request goes out. */
  deadline: number;
  /** Waiting for the window to close, or already on its way (no Undo then). */
  status: 'waiting' | 'sending';
  /** What the receipt says when it is not "Approved ‘title’": "Later until 18:00". */
  receipt?: string;
  /** Later's choice, sent with the request. */
  later?: LaterRequest;
  /** A folded group's Approve all: the items it holds, and whose they are. */
  batch?: { members: AttentionItem[]; who: string };
}

/** The window for an answer: none when its question ends too soon to wait for Undo. */
export function answerWindowMs(expiresAt: number | undefined, now: number, windowMs = UNDO_WINDOW_MS): number {
  return expiresAt !== undefined && expiresAt - now < LAST_MOMENT_MS ? 0 : windowMs;
}

/** What a commit carries besides the action: its receipt words, Later's choice or a group. */
export interface CommitExtra {
  receipt?: string;
  later?: LaterRequest;
  batch?: { members: AttentionItem[]; who: string };
  /** How long it waits for Undo, when it is not the usual time. With 0 it goes out at once. */
  waitMs?: number;
}

export interface HandledReceipt {
  id: number;
  key: string;
  title: string;
  action: ActionId;
  /** When the request settled. */
  at: number;
  outcome: 'done' | 'failed';
  error?: string;
  /** The words, when they are not "Approved ‘title’". */
  text?: string;
}

/** Resolves once the request went through, with words for the list of sent actions when they are not the usual ones. */
export type ActionSender = (
  item: AttentionItem,
  action: ActionId,
  note: string | undefined,
  options: { keepalive: boolean; later?: LaterRequest },
) => Promise<string | void>;

export interface DeferredEvents {
  /** The request went out; `items` are the ones it reached (a group's that did not fail). */
  onSent?: (entry: PendingAction, items: AttentionItem[]) => void;
  /** One item's request failed; for a group this is called per failed item. */
  onFailed?: (entry: PendingAction, error: string) => void;
}

export interface DeferredActions {
  /** Starts the undo window for an action. Null when the item (or one in its group) already has one waiting. */
  commit: (item: AttentionItem, action: ActionId, note?: string, extra?: CommitExtra) => PendingAction | null;
  /** Takes back the action on `key`, or the latest one still waiting. Null when nothing can be undone. */
  undo: (key?: string) => PendingAction | null;
  /** Sends every waiting action now. `keepalive` lets the requests outlive the page. */
  flush: (options?: { keepalive?: boolean }) => void;
  /** The entry an item waits in: its own, or its group's. */
  pendingOf: (key: string) => PendingAction | undefined;
  /** Every action still waiting or sending, oldest first. */
  pending: () => PendingAction[];
  errorOf: (key: string) => string | undefined;
  clearError: (key: string) => void;
  /** The last action sent for the item this visit, and when. */
  sentOf: (key: string) => { action: ActionId; at: number } | undefined;
  /** What was handled this visit, newest first. */
  handled: () => HandledReceipt[];
  subscribe: (listener: () => void) => () => void;
  /** Subscribe only to changes affecting one item key. */
  subscribeKey: (key: string, listener: () => void) => () => void;
  /** Changes on every update, for useSyncExternalStore. */
  version: () => number;
  /** Changes only when a sent entry is recorded, so pending actions don't invalidate sent lookups. */
  sentVersion: () => number;
  setSender: (send: ActionSender) => void;
  setEvents: (events: DeferredEvents) => void;
  /** Sends what is waiting (keepalive) and stops the timers. */
  dispose: () => void;
}

/** The receipt's verb, in the past tense, ahead of the item's title. */
const RECEIPT_WORD: Record<ActionId, string> = {
  approve: 'Approved',
  'request-changes': 'Sent back',
  'approve-proposal': 'Approved',
  'reject-proposal': 'Rejected',
  retry: 'Retried',
  stop: 'Stopped',
  'run-cron': 'Started',
  'pause-cron': 'Paused',
  'allow-once': 'Allowed',
  'allow-always': 'Always allowed',
  deny: 'Denied',
  later: 'Later:',
  'skip-question': 'Skipped',
  'answer-question': 'Answered',
  'mark-seen': 'Marked as seen:',
};

export function receiptText(action: ActionId, title: string): string {
  return `${RECEIPT_WORD[action]} ‘${title}’`;
}

/** A group's receipt: "Approved 6 from Forge". */
export function batchReceiptText(action: ActionId, count: number, who: string): string {
  return `${RECEIPT_WORD[action]} ${count} from ${who}`;
}

export function errorText(action: ActionId, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `Could not ${ACTION_COPY[action].verb}: ${message}`;
}

export function createDeferredActions({
  send: initialSend,
  windowMs = UNDO_WINDOW_MS,
}: {
  send: ActionSender;
  windowMs?: number;
}): DeferredActions {
  let send = initialSend;
  let events: DeferredEvents = {};
  let nextId = 1;
  let version = 0;
  let sentVer = 0;
  const entries = new Map<string, PendingAction>();
  /** A group member's key, to its group's entry key. */
  const memberOf = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const errors = new Map<string, string>();
  const sent = new Map<string, { action: ActionId; at: number }>();
  let handled: HandledReceipt[] = [];
  const listeners = new Set<() => void>();
  const keyListeners = new Map<string, Set<() => void>>();

  const notify = (keys?: Iterable<string>) => {
    version += 1;
    if (keys) {
      const called = new Set<() => void>();
      for (const k of keys) {
        const set = keyListeners.get(k);
        if (!set) continue;
        for (const listener of set) {
          if (!called.has(listener)) {
            called.add(listener);
            listener();
          }
        }
      }
      for (const listener of listeners) {
        if (!called.has(listener)) listener();
      }
      return;
    }
    for (const set of keyListeners.values()) {
      for (const listener of set) listener();
    }
    for (const listener of listeners) listener();
  };

  const clearTimer = (key: string) => {
    const timer = timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(key);
  };

  const fire = (key: string, keepalive: boolean) => {
    const entry = entries.get(key);
    // Single flight: a flushed entry is already sending, and its timer is gone.
    if (!entry || entry.status !== 'waiting') return;
    clearTimer(key);
    const sending: PendingAction = { ...entry, status: 'sending' };
    entries.set(key, sending);
    notify([key, ...(sending.batch?.members.map((m) => m.key) ?? [])]);
    const request = (item: AttentionItem): Promise<string | void> => {
      try {
        return send(item, sending.action, sending.note, { keepalive, later: sending.later });
      } catch (err) {
        return Promise.reject(err);
      }
    };
    if (sending.batch) {
      const { members, who } = sending.batch;
      void Promise.allSettled(members.map(request)).then((results) => {
        if (entries.get(key)?.id !== sending.id) return;
        entries.delete(key);
        for (const member of members) memberOf.delete(member.key);
        const at = Date.now();
        const ok: AttentionItem[] = [];
        const failed: Array<{ member: AttentionItem; error: string }> = [];
        results.forEach((result, index) => {
          const member = members[index];
          if (result.status === 'fulfilled') {
            ok.push(member);
            sent.set(member.key, { action: sending.action, at });
            sentVer += 1;
          } else {
            const error = errorText(sending.action, result.reason);
            errors.set(member.key, error);
            failed.push({ member, error });
          }
        });
        handled = [
          ...failed.map(({ member, error }) => ({ id: sending.id, key: member.key, title: member.title, action: sending.action, at, outcome: 'failed' as const, error })),
          ...(ok.length > 0 ? [{ id: sending.id, key, title: who, action: sending.action, at, outcome: 'done' as const, text: who ? batchReceiptText(sending.action, ok.length, who) : `${RECEIPT_WORD[sending.action].replace(/:$/, '')}: ${ok.length}` }] : []),
          ...handled,
        ];
        notify([key, ...members.map((m) => m.key)]);
        if (ok.length > 0) events.onSent?.(sending, ok);
        for (const { member, error } of failed) {
          events.onFailed?.({ ...sending, key: member.key, item: member, batch: undefined }, error);
        }
      });
      return;
    }
    request(sending.item).then(
      (said) => {
        if (entries.get(key)?.id !== sending.id) return;
        entries.delete(key);
        const at = Date.now();
        const text = said || sending.receipt;
        sent.set(key, { action: sending.action, at });
        sentVer += 1;
        handled = [{ id: sending.id, key, title: sending.item.title, action: sending.action, at, outcome: 'done' as const, ...(text ? { text } : {}) }, ...handled];
        notify([key]);
        events.onSent?.(sending, [sending.item]);
      },
      (err: unknown) => {
        if (entries.get(key)?.id !== sending.id) return;
        entries.delete(key);
        const error = errorText(sending.action, err);
        errors.set(key, error);
        handled = [{ id: sending.id, key, title: sending.item.title, action: sending.action, at: Date.now(), outcome: 'failed' as const, error }, ...handled];
        notify([key]);
        events.onFailed?.(sending, error);
      },
    );
  };

  const commit = (item: AttentionItem, action: ActionId, note?: string, extra: CommitExtra = {}): PendingAction | null => {
    const keys = [item.key, ...(extra.batch?.members.map((member) => member.key) ?? [])];
    if (keys.some((key) => entries.has(key) || memberOf.has(key))) return null;
    const now = Date.now();
    const wait = extra.waitMs ?? (extra.batch ? batchUndoWindowMs(extra.batch.members.length, windowMs) : windowMs);
    const entry: PendingAction = {
      id: nextId++,
      key: item.key,
      item,
      action,
      note,
      createdAt: now,
      deadline: now + wait,
      status: 'waiting',
      ...(extra.receipt ? { receipt: extra.receipt } : {}),
      ...(extra.later ? { later: extra.later } : {}),
      ...(extra.batch ? { batch: extra.batch } : {}),
    };
    entries.set(item.key, entry);
    for (const key of keys) errors.delete(key);
    for (const member of extra.batch?.members ?? []) memberOf.set(member.key, item.key);
    if (wait > 0) timers.set(item.key, setTimeout(() => fire(item.key, false), wait));
    notify(keys);
    if (wait <= 0) fire(item.key, false);
    return entry;
  };

  const undo = (key?: string): PendingAction | null => {
    let entry: PendingAction | undefined;
    if (key !== undefined) {
      entry = entries.get(key);
    } else {
      for (const candidate of entries.values()) {
        if (candidate.status === 'waiting' && (!entry || candidate.id > entry.id)) entry = candidate;
      }
    }
    if (!entry || entry.status !== 'waiting') return null;
    clearTimer(entry.key);
    entries.delete(entry.key);
    const affected = [entry.key, ...(entry.batch?.members.map((m) => m.key) ?? [])];
    for (const member of entry.batch?.members ?? []) memberOf.delete(member.key);
    notify(affected);
    return entry;
  };

  const flush = ({ keepalive = false }: { keepalive?: boolean } = {}) => {
    for (const key of [...entries.keys()]) fire(key, keepalive);
  };

  return {
    commit,
    undo,
    flush,
    pendingOf: (key) => {
      const group = memberOf.get(key);
      return entries.get(key) ?? (group !== undefined ? entries.get(group) : undefined);
    },
    pending: () => [...entries.values()].sort((a, b) => a.id - b.id),
    errorOf: (key) => errors.get(key),
    clearError: (key) => {
      if (errors.delete(key)) notify([key]);
    },
    sentOf: (key) => sent.get(key),
    handled: () => handled,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeKey: (key, listener) => {
      let set = keyListeners.get(key);
      if (!set) {
        set = new Set();
        keyListeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) keyListeners.delete(key);
      };
    },
    version: () => version,
    sentVersion: () => sentVer,
    setSender: (next) => { send = next; },
    setEvents: (next) => { events = next; },
    dispose: () => {
      flush({ keepalive: true });
      for (const key of [...timers.keys()]) clearTimer(key);
    },
  };
}

/**
 * One store for the board. Pending actions are sent at once when the page is hidden or
 * unloaded, and when the board itself goes away.
 */
export function useDeferredActions(send: ActionSender, windowMs = UNDO_WINDOW_MS): DeferredActions {
  const [store] = useState(() => createDeferredActions({ send, windowMs }));
  useEffect(() => {
    store.setSender(send);
  }, [store, send]);
  useEffect(() => {
    const flushNow = () => store.flush({ keepalive: true });
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    window.addEventListener('pagehide', flushNow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      document.removeEventListener('visibilitychange', onVisibility);
      store.dispose();
    };
  }, [store]);
  return store;
}
