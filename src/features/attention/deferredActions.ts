/**
 * Deferred sends with undo: the one life of a decision on the Desk.
 *
 * 1. Waiting. It applies on screen at once, and its request goes out only when the undo window closes, so
 *    that the operator can take it back. What was decided is copied at the press (the item with its version
 *    or id, the note, the answer), so nothing that happens elsewhere meanwhile can change it. The rest of the
 *    app knows that it is on its way ({@link ./onTheWay}).
 * 2. Sending. The window has closed, or something could not wait for it: the Desk left the screen, a message
 *    goes to the same chat, or the page is hidden or closed (then with keepalive).
 * 3. Sent, failed or unsent. The list of what was handled keeps the first two. A failure is told until it was
 *    seen. What could not go out because the line was down stays here as unsent. It claims nothing, the rest
 *    of the app asks for it again, and it only goes out when the operator says so.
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

import { useEffect, useLayoutEffect, useState } from 'react';
import type { TaskStatus } from '@/features/kanban/types';
import type { PromptDrafts } from '@/features/questions/questionModel';
import { isLostAnswer } from '@/lib/lostAnswer';
import type { LaterRequest } from './later';
import { publishOnTheWay, type OnTheWay, type TaskDecision } from './onTheWay';
import type { AttentionItem } from './types';
import { ACTION_COPY, type ActionId } from './useAttentionActions';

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
  /** Waiting for the window to close, already on its way (no Undo then), or kept back because the line was down. */
  status: 'waiting' | 'sending' | 'unsent';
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

/** What a commit carries besides the action: its receipt words, Later's choice, an answer or a group. */
export interface CommitExtra {
  receipt?: string;
  later?: LaterRequest;
  /** The answer as it stood at the press. It is not part of the entry, which is drawn, as it can be private. */
  answer?: PromptDrafts;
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

/** What came of a request, when there is more to say than that it went through. */
export interface Done {
  /** What really happened, when that is not what was said at the press. */
  text?: string;
  /** The task as it came back. */
  task?: { version: number; status: TaskStatus };
}

/** Resolves once the request went through. */
export type ActionSender = (
  item: AttentionItem,
  action: ActionId,
  note: string | undefined,
  options: { keepalive: boolean; later?: LaterRequest; answer?: PromptDrafts },
) => Promise<Done | void>;

/** The last action of an item that failed, until it was seen. */
export interface FailedAction {
  key: string;
  item: AttentionItem;
  action: ActionId;
  note?: string;
  /** "Could not approve: ..." */
  error: string;
}

export interface DeferredEvents {
  /** The request went out; `items` are the ones it reached (a group's that did not fail). */
  onSent?: (entry: PendingAction, items: AttentionItem[]) => void;
  /** One item's request failed; for a group this is called per failed item. */
  onFailed?: (entry: PendingAction, error: string) => void;
  /** Its time was over while the line was down. */
  onUnsent?: (entry: PendingAction) => void;
}

export interface SentAction {
  action: ActionId;
  at: number;
  text?: string;
}

export interface DeferredActions {
  /**
   * Starts the undo window for an action. Null when the item (or one in its group) already has one waiting. An
   * unsent one makes way: the item was open again.
   */
  commit: (item: AttentionItem, action: ActionId, note?: string, extra?: CommitExtra) => PendingAction | null;
  /** Takes back the action on `key`, or the latest one that has not been sent. Null when nothing can be undone. */
  undo: (key?: string) => PendingAction | null;
  /** Sends every waiting action now. `keepalive` lets the requests outlive the page. */
  flush: (options?: { keepalive?: boolean }) => void;
  /**
   * Sends the actions on these items now, in the order they were made, and waits for them. Resolves with why
   * one did not go through, or null.
   */
  sendNow: (keys: readonly string[]) => Promise<string | null>;
  /** Sends one that is unsent, now that it can go out. */
  resend: (key: string) => void;
  /** An unsent one that has nothing left to be sent to: it is told as failed. */
  giveUp: (key: string, reason: string) => void;
  /** The entry an item waits in: its own, or its group's. */
  pendingOf: (key: string) => PendingAction | undefined;
  /** Every action still waiting, sending or unsent, oldest first. */
  pending: () => PendingAction[];
  errorOf: (key: string) => string | undefined;
  /** What failed and was not seen yet, oldest first. */
  failures: () => FailedAction[];
  clearError: (key: string) => void;
  /** The last action sent for the item this visit, when, and what really happened when that was something else. */
  sentOf: (key: string) => SentAction | undefined;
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
  /** Says whether an action can go out at the moment. */
  setGate: (canSend: (action: ActionId) => boolean) => void;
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
  if (isLostAnswer(err)) return `The line was lost before an answer came, so nobody knows yet whether this was ${ACTION_COPY[action].done.toLowerCase()}.`;
  const message = err instanceof Error ? err.message : String(err);
  return `Could not ${ACTION_COPY[action].verb}: ${message}`;
}

/** Where an action takes its task, for the board and the task's page. Null for what moves no task. */
function taskDecisionOf(action: ActionId, item: AttentionItem): TaskDecision | null {
  switch (action) {
    case 'approve': return { to: 'done', how: 'moves' };
    case 'request-changes': return item.ownerId ? { to: 'in-progress', how: 'starts' } : { to: 'todo', how: 'moves' };
    case 'retry': return item.detail.resultRunKey ? null : { to: 'in-progress', how: 'starts' };
    case 'stop': return { to: 'todo', how: 'stops' };
    default: return null;
  }
}

/** What is on its way, by what it answers. Later and Mark seen answer nothing: the item goes on waiting. */
function onTheWayOf(entries: Iterable<PendingAction>, landed: ReadonlyMap<string, TaskDecision>): OnTheWay {
  const questions = new Set<string>();
  const commands = new Set<string>();
  const proposals = new Set<string>();
  const tasks = new Map(landed);
  for (const { action, item, batch, status } of entries) {
    if (status === 'unsent') continue;
    for (const { kind, sourceId, ...rest } of batch?.members ?? [item]) {
      if (action === 'answer-question' || action === 'skip-question') questions.add(sourceId);
      else if (action === 'approve-proposal' || action === 'reject-proposal') proposals.add(sourceId);
      else if (kind === 'approval' && action !== 'later') commands.add(sourceId);
      else {
        const decision = taskDecisionOf(action, { kind, sourceId, ...rest });
        if (decision) tasks.set(sourceId, decision);
      }
    }
  }
  return { questions, commands, proposals, tasks };
}

const NOT_SENT = 'not connected';

export function createDeferredActions({
  send: initialSend,
  windowMs = UNDO_WINDOW_MS,
  publish,
}: {
  send: ActionSender;
  windowMs?: number;
  /** Told what is on its way whenever that changes. */
  publish?: (next: OnTheWay) => void;
}): DeferredActions {
  let send = initialSend;
  let canSend: (action: ActionId) => boolean = () => true;
  let events: DeferredEvents = {};
  let nextId = 1;
  let version = 0;
  let sentVer = 0;
  const entries = new Map<string, PendingAction>();
  /** A group member's key, to its group's entry key. */
  const memberOf = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const answers = new Map<string, PromptDrafts>();
  /** Requests that are out, by entry key. Each ends with why it failed, or null. */
  const flights = new Map<string, Promise<string | null>>();
  const errors = new Map<string, FailedAction>();
  const sent = new Map<string, SentAction>();
  /** Tasks as they came back, until the boards have read them. */
  const landed = new Map<string, TaskDecision>();
  let handled: HandledReceipt[] = [];
  const listeners = new Set<() => void>();
  const keyListeners = new Map<string, Set<() => void>>();

  const notify = (keys: Iterable<string>) => {
    version += 1;
    publish?.(onTheWayOf(entries.values(), landed));
    const called = new Set<() => void>();
    const tell = (listener: () => void) => {
      if (called.has(listener)) return;
      called.add(listener);
      listener();
    };
    for (const key of keys) for (const listener of [...keyListeners.get(key) ?? []]) tell(listener);
    for (const listener of [...listeners]) tell(listener);
  };

  const clearTimer = (key: string) => {
    const timer = timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(key);
  };

  const keysOf = ({ key, batch }: PendingAction) => [key, ...(batch?.members.map((member) => member.key) ?? [])];

  /** The entry is over, however it ended. */
  const close = (entry: PendingAction) => {
    clearTimer(entry.key);
    entries.delete(entry.key);
    answers.delete(entry.key);
    for (const member of entry.batch?.members ?? []) memberOf.delete(member.key);
  };

  const fail = (entry: PendingAction, item: AttentionItem, reason: unknown): HandledReceipt => {
    const error = errorText(entry.action, reason);
    errors.set(item.key, { key: item.key, item, action: entry.action, error, ...(entry.note ? { note: entry.note } : {}) });
    return { id: entry.id, key: item.key, title: item.title, action: entry.action, at: Date.now(), outcome: 'failed', error };
  };

  const fire = (key: string, keepalive: boolean) => {
    const entry = entries.get(key);
    // Single flight: a flushed entry is already sending, and its timer is gone.
    if (!entry || entry.status === 'sending') return;
    clearTimer(key);
    if (!canSend(entry.action)) {
      entries.set(key, { ...entry, status: 'unsent' });
      notify(keysOf(entry));
      events.onUnsent?.(entry);
      return;
    }
    const sending: PendingAction = { ...entry, status: 'sending' };
    entries.set(key, sending);
    const members = sending.batch?.members ?? [sending.item];
    const answer = answers.get(key);
    const request = async (item: AttentionItem) => send(item, sending.action, sending.note, { keepalive, later: sending.later, ...(answer ? { answer } : {}) });
    const flight = Promise.allSettled(members.map(request)).then((results) => {
      close(sending);
      flights.delete(key);
      const at = Date.now();
      const ok: AttentionItem[] = [];
      const failed: { member: AttentionItem; receipt: HandledReceipt }[] = [];
      let text = sending.receipt;
      results.forEach((result, index) => {
        const member = members[index];
        if (result.status === 'rejected') {
          failed.push({ member, receipt: fail(sending, member, result.reason) });
          return;
        }
        const done = result.value ?? {};
        ok.push(member);
        if (done.text) text = done.text;
        sent.set(member.key, { action: sending.action, at, ...(done.text ? { text: done.text } : {}) });
        const decision = done.task && taskDecisionOf(sending.action, member);
        if (done.task && decision) landed.set(member.sourceId, { ...decision, to: done.task.status, version: done.task.version });
      });
      if (ok.length > 0) sentVer += 1;
      if (sending.batch && ok.length > 0) {
        const { who } = sending.batch;
        text = who ? batchReceiptText(sending.action, ok.length, who) : `${RECEIPT_WORD[sending.action].replace(/:$/, '')}: ${ok.length}`;
      }
      handled = [
        ...failed.map(({ receipt }) => receipt),
        ...(ok.length > 0 ? [{
          id: sending.id, key, title: sending.batch ? sending.batch.who : sending.item.title, action: sending.action, at, outcome: 'done' as const, ...(text ? { text } : {}),
        }] : []),
        ...handled,
      ];
      notify(keysOf(sending));
      if (ok.length > 0) events.onSent?.(sending, ok);
      for (const { member, receipt } of failed) {
        events.onFailed?.({ ...sending, key: member.key, item: member, batch: undefined }, receipt.error ?? '');
      }
      return failed[0]?.receipt.error ?? null;
    });
    flights.set(key, flight);
    notify(keysOf(sending));
  };

  const commit = (item: AttentionItem, action: ActionId, note?: string, extra: CommitExtra = {}): PendingAction | null => {
    const keys = [item.key, ...(extra.batch?.members.map((member) => member.key) ?? [])];
    // What was never sent is replaced by what is decided now
    const makesWay = (key: string) => { const entry = entries.get(key); return entry?.status === 'unsent' && !entry.batch; };
    if (keys.some((key) => (entries.has(key) && !makesWay(key)) || memberOf.has(key))) return null;
    for (const key of keys) { const entry = entries.get(key); if (entry) close(entry); }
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
    if (extra.answer) answers.set(item.key, extra.answer);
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
        if (candidate.status !== 'sending' && (!entry || candidate.id > entry.id)) entry = candidate;
      }
    }
    if (!entry || entry.status === 'sending') return null;
    close(entry);
    notify(keysOf(entry));
    return entry;
  };

  const inOrder = () => [...entries.values()].sort((a, b) => a.id - b.id);

  const flush = ({ keepalive = false }: { keepalive?: boolean } = {}) => {
    // What is unsent waits for a word of the operator: it does not go out by itself
    for (const { key, status } of inOrder()) if (status === 'waiting') fire(key, keepalive);
  };

  const pendingOf = (key: string) => {
    const group = memberOf.get(key);
    return entries.get(key) ?? (group !== undefined ? entries.get(group) : undefined);
  };

  return {
    commit,
    undo,
    flush,
    sendNow: async (keys) => {
      const wanted = new Set(keys.flatMap((key) => pendingOf(key)?.key ?? []));
      const out = inOrder().filter(({ key }) => wanted.has(key));
      for (const { key, status, action } of out) if (status === 'waiting' || (status === 'unsent' && canSend(action))) fire(key, false);
      const ends = await Promise.all(out.map(({ key, action }) => {
        const flight = flights.get(key);
        return flight ?? (entries.get(key)?.status === 'unsent' ? errorText(action, NOT_SENT) : null);
      }));
      return ends.find((end) => end !== null) ?? null;
    },
    resend: (key) => {
      const entry = entries.get(key);
      if (entry?.status === 'unsent' && canSend(entry.action)) fire(key, false);
    },
    giveUp: (key, reason) => {
      const entry = entries.get(key);
      if (entry?.status !== 'unsent') return;
      close(entry);
      handled = [...(entry.batch?.members ?? [entry.item]).map((item) => fail(entry, item, reason)), ...handled];
      notify(keysOf(entry));
    },
    pendingOf,
    pending: inOrder,
    errorOf: (key) => errors.get(key)?.error,
    failures: () => [...errors.values()],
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
    setGate: (next) => { canSend = next; },
    setEvents: (next) => { events = next; },
    dispose: () => {
      flush({ keepalive: true });
      for (const key of [...timers.keys()]) clearTimer(key);
    },
  };
}

/**
 * One store for the board. Pending actions are sent at once when the board leaves the screen (Undo cannot be
 * reached from anywhere else), when the page is hidden or unloaded, and when the board itself goes away.
 */
export function useDeferredActions(send: ActionSender, active = true, windowMs = UNDO_WINDOW_MS): DeferredActions {
  const [store] = useState(() => createDeferredActions({ send, windowMs, publish: publishOnTheWay }));
  useEffect(() => {
    store.setSender(send);
  }, [store, send]);
  useLayoutEffect(() => {
    if (!active) store.flush();
  }, [store, active]);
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
