/**
 * The scratchpad on this device: the server's notes, the notes still to be sent, and the text
 * being edited. Kept outside React so a change to a note never renders the app shell.
 *
 * A new note goes to the device's outbox first and leaves it only when the server confirms the
 * note under the same ID. The server's notes carry a revision that grows by one with each change:
 * the next one in line is applied as it arrives, and any gap means reading the whole list again.
 */
import { useSyncExternalStore } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { createNote, deleteNote, listNotes, updateNote, type NoteSnapshot } from './api';
import { readEdits, readPending, writeEdit, writePending } from './drafts';
import { deviceOutbox, type Outbox } from './outbox';
import { NOTE_TEXT_MAX, type Note, type NoteEdit, type OutboxNote } from './types';

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Device storage that has not answered by now is treated as unavailable. */
const DEVICE_STORAGE_TIMEOUT_MS = 2_000;
const DEVICE_TIMEOUT = new Error('Device storage timed out');
const NOTICE_MS = 2_500;

type OutboxRow = OutboxNote & { delivery: 'pending' | 'refused'; waiting: boolean };

function outboxRow(entry: OutboxNote, waiting: boolean): OutboxRow {
  return { ...entry, delivery: entry.refused ? 'refused' : 'pending', waiting: !entry.refused && waiting };
}

export interface PadState {
  status: 'idle' | 'loading' | 'ready' | 'failed' | 'unreadable';
  notes: Note[];
  /** `waiting` is set once a send did not get through, or while the device is offline. */
  outbox: OutboxRow[];
  edits: Record<string, NoteEdit>;
  /** Notes with a save or delete on its way. */
  busy: Record<string, boolean>;
  /** What went wrong with a note, shown in its row. */
  problems: Record<string, string>;
  /** The note just written, while its confirmation shows. */
  savedId: string | null;
}

export function saveNotice({ savedId, notes, outbox }: PadState): string | null {
  if (!savedId) return null;
  if (notes.some((note) => note.id === savedId)) return 'Note saved';
  const entry = outbox.find((note) => note.id === savedId);
  if (entry?.delivery === 'refused') return 'Nerve did not accept this note.';
  if (!entry) return null;
  return entry.waiting ? 'Saved on this device. Waiting to sync.' : 'Saved on this device';
}

const EMPTY: PadState = {
  status: 'idle', notes: [], outbox: [], edits: {}, busy: {}, problems: {}, savedId: null,
};

function retryDelay(failures: number, result: { kind: string; afterMs?: number }): number {
  return result.afterMs || Math.min(RETRY_MIN_MS * 2 ** failures, RETRY_MAX_MS);
}

function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // randomUUID is missing when Nerve is opened over plain HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  if (!(id in record)) return record;
  const rest = { ...record };
  delete rest[id];
  return rest;
}

function upsert(notes: Note[], note: Note): Note[] {
  return notes.some((other) => other.id === note.id)
    ? notes.map((other) => (other.id === note.id ? note : other))
    : [...notes, note];
}

function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(DEVICE_TIMEOUT), DEVICE_STORAGE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Whether the note's text moved on elsewhere since this edit began. */
export function editConflicts(edit: NoteEdit, note: Note): boolean {
  return note.version !== edit.version && note.text !== edit.baseText;
}

export function createNotesStore(outbox: Outbox = deviceOutbox) {
  // Only the snapshot shown to the operator includes optimistic flags.
  let state = EMPTY;
  let visible = state;
  const pendingFlags = new Set<{ id: string; patch: Partial<Pick<Note, 'pinned' | 'archivedAt'>> }>();
  const listeners = new Set<() => void>();
  let session: symbol | null = null;

  let revision = 0;
  let refreshing: Promise<void> | null = null;
  let refreshAgain = false;
  let refreshFailures = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  let sending = false;
  let sendAgain = false;
  let sendFailures = 0;
  let retryAt = 0;
  const captures = new Map<string, { text: string; result: Promise<boolean> }>();
  const outboxProblems = new Set<string>();
  const unsavedRefusals = new Set<string>();
  let sendTimer: ReturnType<typeof setTimeout> | undefined;

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Also keep retry IDs in memory when localStorage is blocked. */
  const unconfirmed = new Map<string, OutboxNote>();
  let flagChanges: Promise<void> = Promise.resolve();

  function set(next: Partial<PadState>) {
    state = { ...state, ...next };
    visible = state;
    for (const { id, patch } of pendingFlags) {
      const notes = visible.notes.map((note) => note.id === id ? { ...note, ...patch } : note);
      visible = { ...visible, notes };
    }
    for (const listener of listeners) listener();
  }

  function setProblem(id: string, message: string | null, owner: 'note' | 'outbox' = 'note') {
    if (owner === 'outbox' && message) outboxProblems.add(id);
    else outboxProblems.delete(id);
    set({ problems: message ? { ...state.problems, [id]: message } : without(state.problems, id) });
  }

  function setEdit(id: string, edit: NoteEdit | null) {
    writeEdit(id, edit);
    set({ edits: edit ? { ...state.edits, [id]: edit } : without(state.edits, id) });
  }

  // ── The server's notes ─────────────────────────────────────────────

  function refresh(): Promise<void> {
    clearTimeout(refreshTimer);
    if (refreshing) {
      refreshAgain = true;
      return refreshing;
    }
    const active = session;
    refreshing = (async () => {
      do {
        refreshAgain = false;
        const revisionBefore = revision;
        const result = await listNotes();
        if (active !== session) return;
        // A second read was requested while this one was on its way. Do not replace newer notes.
        if (refreshAgain) continue;
        if (result.kind !== 'ok') {
          if (state.status !== 'ready') {
            set({ status: result.kind === 'unreadable' ? 'unreadable' : 'failed' });
          } else {
            const backoff = retryDelay(refreshFailures, result);
            refreshFailures += 1;
            refreshTimer = setTimeout(() => void refresh(), backoff);
          }
          return;
        }
        refreshFailures = 0;
        // A change overtook this answer. Without one, a lower revision means the file was replaced.
        if (result.value.revision < revision && revision !== revisionBefore) {
          refreshAgain = true;
          continue;
        }
        revision = result.value.revision;
        partialRevisions.clear();
        set({ status: 'ready', notes: result.value.notes });
      } while (refreshAgain);
    })().finally(() => { if (active === session) refreshing = null; });
    return refreshing;
  }

  // Before there is a complete list: the newest revision applied to each note, deletions included,
  // so an older answer cannot undo a newer event. It does not move the list's revision.
  const partialRevisions = new Map<string, number>();

  /** A note this device saw deleted. Before a complete list, nothing older may bring it back. */
  function removedHere(id: string) {
    if (state.status !== 'ready') partialRevisions.set(id, Number.POSITIVE_INFINITY);
    // A list read that began before the delete would show the note again.
    if (state.status === 'loading') refreshAgain = true;
    set({ notes: state.notes.filter((other) => other.id !== id) });
  }

  function receive(newRevision: number, id: string, change: (notes: Note[]) => Note[], changed: boolean) {
    if (state.status === 'loading') refreshAgain = true;
    if (state.status !== 'ready') {
      // A snapshot no newer than what this note already showed, or one of a note deleted here, is stale.
      if (newRevision <= (partialRevisions.get(id) ?? -1)) return;
      partialRevisions.set(id, newRevision);
      // A confirmed note can leave the outbox even before we have a complete list.
      set({ notes: change(state.notes) });
      return;
    }
    if (newRevision === revision) return;
    if (newRevision > revision) set({ notes: change(state.notes) });
    // A retry or conflict can report another note's revision, even the very next one.
    if (changed && newRevision === revision + 1) revision = newRevision;
    else void refresh();
  }

  function receiveNote({ note, revision, changed }: NoteSnapshot) {
    receive(revision, note.id, (notes) => upsert(notes, note), changed);
  }

  // ── Notes on their way ─────────────────────────────────────────────

  function clearOutboxRow(id: string) {
    unsavedRefusals.delete(id);
    // The confirmed note may already have a failed edit of its own.
    const problems = outboxProblems.delete(id) ? without(state.problems, id) : state.problems;
    set({ outbox: state.outbox.filter((entry) => entry.id !== id), problems });
  }

  function respectRetryAfter(afterMs: number) {
    retryAt = Math.max(retryAt, Date.now() + afterMs);
  }

  function retrySend(result: { kind: string; afterMs?: number }) {
    const delay = retryDelay(sendFailures, result);
    sendFailures += 1;
    if (result.afterMs) respectRetryAfter(result.afterMs);
    set({ outbox: state.outbox.map((entry) => outboxRow(entry, true)) });
    return delay;
  }

  /** Sends what is waiting, oldest first. Returns how long to wait when one did not get through. */
  async function sendOutbox(active: symbol): Promise<number | null> {
    const stored = await within(outbox.all()).catch(() => null);
    if (active !== session) return null;
    if (!stored) return retrySend({ kind: 'retry' });
    // A write overtook this read. The next pass will include it.
    if (sendAgain) return null;
    const waiting = new Map(state.outbox.map((entry) => [entry.id, entry.waiting]));
    set({ outbox: stored.map((entry) => outboxRow(
      unsavedRefusals.has(entry.id) ? { ...entry, refused: true } : entry, waiting.get(entry.id) ?? true,
    )) });
    for (const entry of stored) {
      if (entry.refused || unsavedRefusals.has(entry.id)) continue;
      // A direct send may have received a rate limit while this pass was in progress.
      const remaining = retryAt - Date.now();
      if (remaining > 0) return remaining;
      const result = await createNote(entry);
      if (active !== session) return null;
      if (result.kind === 'ok' || result.kind === 'deleted') {
        if (result.kind === 'ok') receiveNote(result.value);
        // A failed cleanup here can safely replay the same ID.
        await within(outbox.remove(entry.id)).catch(() => {});
        if (active !== session) return null;
        clearOutboxRow(entry.id);
      } else if (result.kind === 'refused') {
        try {
          const marked = await within(outbox.markRefused(entry.id));
          if (active !== session) return null;
          if (!marked) {
            clearOutboxRow(entry.id);
            continue;
          }
        } catch {
          if (active !== session) return null;
          unsavedRefusals.add(entry.id);
        }
        const refused = { ...entry, refused: true };
        set({ outbox: state.outbox.map((other) => other.id === entry.id ? outboxRow(refused, false) : other) });
      } else {
        return retrySend(result);
      }
    }
    sendFailures = 0;
    return null;
  }

  async function flush(): Promise<void> {
    const active = session;
    if (!active) return;
    if (sending) {
      sendAgain = true;
      return;
    }
    clearTimeout(sendTimer);
    const remaining = retryAt - Date.now();
    if (remaining > 0) {
      sendTimer = setTimeout(() => void flush(), remaining);
      return;
    }
    sending = true;
    try {
      do {
        sendAgain = false;
        const waitMs = await sendOutbox(active);
        if (active !== session) return;
        if (waitMs !== null) {
          sendTimer = setTimeout(() => void flush(), waitMs);
          return;
        }
      } while (sendAgain);
    } finally {
      if (active === session) sending = false;
    }
  }

  function confirmSaved(id: string) {
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => set({ savedId: null }), NOTICE_MS);
    set({ savedId: id });
  }

  function forgetPending(source: string, id?: string) {
    if (!id || unconfirmed.get(source)?.id === id) unconfirmed.delete(source);
    if (!id || readPending(source)?.id === id) writePending(source, null);
  }

  /** Keeps a new note. False means nothing has it yet, so the caller must hold on to the text. */
  function capture(rawText: string, source = 'draft'): Promise<boolean> {
    const text = rawText.trim();
    const active = session;
    if (!active || !text || text.length > NOTE_TEXT_MAX) return Promise.resolve(false);
    const underway = captures.get(source);
    if (underway) {
      if (underway.text === text) return underway.result;
      // A reopened box may already contain different text. Never acknowledge it as the first save.
      return underway.result.then(() => active === session && capture(text, source));
    }
    const result = keepNote(text, source, active).finally(() => {
      if (active === session) captures.delete(source);
    });
    captures.set(source, { text, result });
    return result;
  }

  async function keepNote(text: string, source: string, active: symbol): Promise<boolean> {
    const pending = unconfirmed.get(source) ?? readPending(source);
    if (pending && pending.text !== text) forgetPending(source, pending.id);
    const entry: OutboxNote = pending?.text === text ? pending : { id: newId(), text, createdAt: Date.now() };
    try {
      await within(outbox.put(entry));
    } catch (error) {
      if (active !== session) return false;
      // A timed-out write may still commit. Retry under this ID even when a rate limit delays the POST.
      unconfirmed.set(source, entry);
      writePending(source, entry);
      if (Date.now() < retryAt) return false;
      const result = await createNote(entry);
      if (active !== session) return false;
      if (result.kind === 'retry' && result.afterMs) respectRetryAfter(result.afterMs);
      // A refusal does not cancel this write or an earlier attempt under the same ID.
      const mayStillCommit = error === DEVICE_TIMEOUT || entry === pending;
      if (result.kind === 'ok' || result.kind === 'deleted' || (result.kind === 'refused' && !mayStillCommit)) {
        forgetPending(source, entry.id);
      }
      if (result.kind !== 'ok') return false;
      receiveNote(result.value);
      confirmSaved(entry.id);
      return true;
    }
    if (active !== session) return false;
    forgetPending(source, entry.id);
    const row = outboxRow(entry, !readOnlineStatus() || Date.now() < retryAt);
    set({ outbox: [...state.outbox.filter((other) => other.id !== entry.id), row] });
    confirmSaved(entry.id);
    void flush();
    return true;
  }

  async function resend(id: string) {
    const entry = state.outbox.find((other) => other.id === id);
    if (!entry) return;
    const active = session;
    try {
      await within(outbox.put({ id, text: entry.text, createdAt: entry.createdAt }));
    } catch {
      if (active === session) setProblem(id, 'Could not send this note. Try again in a moment.', 'outbox');
      return;
    }
    if (active !== session) return;
    unsavedRefusals.delete(id);
    setProblem(id, null);
    await flush();
  }

  // ── Changing a note ────────────────────────────────────────────────

  const find = (id: string) => state.notes.find((note) => note.id === id);

  function startEdit(id: string) {
    const note = find(id);
    if (note) setEdit(id, { text: note.text, baseText: note.text, version: note.version });
  }

  function changeEdit(id: string, text: string) {
    const edit = state.edits[id];
    if (edit) setEdit(id, { ...edit, text });
  }

  function dropEdit(id: string) {
    forgetPending(id);
    setEdit(id, null);
    setProblem(id, null);
  }

  async function saveEdit(id: string): Promise<void> {
    const edit = state.edits[id];
    const text = edit?.text.trim();
    if (!text || text.length > NOTE_TEXT_MAX || state.busy[id]) return;
    if (text === edit.baseText) {
      dropEdit(id);
      return;
    }
    setProblem(id, null);
    set({ busy: { ...state.busy, [id]: true } });
    const note = find(id);
    const version = note?.text === edit.baseText ? note.version : edit.version;
    const active = session;
    const result = await updateNote(id, { text, version });
    if (active !== session) return;
    set({ busy: without(state.busy, id) });
    if (result.kind === 'ok') {
      receiveNote(result.value);
      const typedSince = state.edits[id]?.text;
      if (typedSince === edit.text || typedSince === undefined) dropEdit(id);
      else setEdit(id, { text: typedSince, baseText: text, version: result.value.note.version });
    } else if (result.kind === 'conflict') {
      receiveNote(result.value);
    } else if (result.kind === 'deleted') {
      removedHere(id);
    } else {
      setProblem(id, 'Could not save. Your text is kept here, so try again in a moment.');
    }
  }

  /** Saves the edit over the text that came from the other device, which the row has just shown. */
  async function saveEditOverNewer(id: string): Promise<void> {
    const edit = state.edits[id];
    const note = find(id);
    const length = edit?.text.trim().length;
    if (!note || !length || length > NOTE_TEXT_MAX || state.busy[id]) return;
    setEdit(id, { ...edit, baseText: note.text, version: note.version });
    await saveEdit(id);
  }

  async function saveEditAsNew(id: string): Promise<void> {
    const edit = state.edits[id];
    if (!edit || state.busy[id]) return;
    setProblem(id, null);
    set({ busy: { ...state.busy, [id]: true } });
    const active = session;
    try {
      const kept = await capture(edit.text, id);
      if (active !== session || state.edits[id]?.text !== edit.text) return;
      if (kept) dropEdit(id);
      else setProblem(id, 'Could not save. Your text is kept here, so try again in a moment.');
    } finally {
      if (active === session) set({ busy: without(state.busy, id) });
    }
  }

  function setFlag(id: string, flag: 'pinned' | 'archived', on: boolean): Promise<void> {
    if (!find(id)) return Promise.resolve();
    const patch = flag === 'pinned' ? { pinned: on } : { archivedAt: on ? Date.now() : null };
    const pending = { id, patch };
    pendingFlags.add(pending);
    setProblem(id, null);
    // One at a time, so pin and unpin in a row reach the server in that order.
    flagChanges = flagChanges.then(async () => {
      if (!pendingFlags.has(pending)) return;
      const result = await updateNote(id, { [flag]: on });
      if (!pendingFlags.delete(pending)) return;
      if (result.kind === 'ok') {
        receiveNote(result.value);
        setProblem(id, null);
      } else if (result.kind === 'deleted') {
        removedHere(id);
      } else {
        const action = flag === 'pinned' ? (on ? 'pin' : 'unpin') : (on ? 'archive' : 'restore');
        setProblem(id, `Could not ${action} this note. Try again in a moment.`);
      }
    });
    return flagChanges;
  }

  /** Confirmations for server notes pass the version shown when Delete was chosen. */
  async function remove(id: string, version = find(id)?.version): Promise<void> {
    const active = session;
    if (version === undefined) {
      if (!state.outbox.some((entry) => entry.id === id && entry.refused)) return;
      try {
        await within(outbox.remove(id));
      } catch {
        if (active === session) setProblem(id, 'Could not delete this note. Try again in a moment.', 'outbox');
        return;
      }
      if (active !== session) return;
      if (state.savedId === id) set({ savedId: null });
      clearOutboxRow(id);
      return;
    }
    setProblem(id, null);
    set({ busy: { ...state.busy, [id]: true } });
    const result = await deleteNote(id, version);
    if (active !== session) return;
    set({ busy: without(state.busy, id) });
    if (result.kind === 'ok' || result.kind === 'deleted') {
      removedHere(id);
      dropEdit(id);
    } else if (result.kind === 'conflict') {
      receiveNote(result.value);
      setProblem(id, 'This note changed on another device, so it was not deleted.');
    } else {
      setProblem(id, 'Could not delete this note. Try again in a moment.');
    }
  }

  // ── Lifetime ───────────────────────────────────────────────────────

  /** Read the notes the first time the pad opens, and again after a failure. */
  function load(): void {
    if (!session || state.status === 'ready' || state.status === 'loading') return;
    set({ status: 'loading' });
    void refresh();
  }

  function handleServerEvent(event: { event: string; data: unknown }): void {
    if (!session) return;
    // The stream does not replay changes made between the first read and subscription.
    if (event.event === 'connected') return handleReconnect();
    if (event.event !== 'scratchpad.changed') return;
    if (state.status === 'idle' && !state.notes.length) return;
    const data = event.data as { revision: number; note?: Note; deletedId?: string };
    const { note, deletedId } = data;
    const id = note?.id ?? deletedId;
    if (!id) return;
    receive(data.revision, id, (notes) => (note ? upsert(notes, note) : notes.filter((other) => other.id !== deletedId)), true);
  }

  /** Back in touch with the server: send what waited and read what changed meanwhile. */
  function handleReconnect(): void {
    if (!session) return;
    void flush();
    if (state.status === 'ready' || state.status === 'loading') void refresh();
    else if (state.status !== 'idle') load();
  }

  function start(): () => void {
    session = Symbol();
    set({ edits: readEdits() });
    void flush();
    const unsubscribe = subscribeToOnlineStatus((online) => { if (online) handleReconnect(); });
    const onVisible = () => { if (document.visibilityState === 'visible') void flush(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      session = null;
      refreshing = null;
      sending = false;
      sendFailures = 0;
      retryAt = 0;
      captures.clear();
      unsavedRefusals.clear();
      outboxProblems.clear();
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(sendTimer);
      clearTimeout(refreshTimer);
      refreshFailures = 0;
      clearTimeout(noticeTimer);
      // Signed out: no note text stays in memory.
      revision = 0;
      partialRevisions.clear();
      unconfirmed.clear();
      pendingFlags.clear();
      set(EMPTY);
    };
  }

  return {
    getState: () => visible,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start, load, handleServerEvent, handleReconnect,
    capture, resend, startEdit, changeEdit, dropEdit, saveEdit, saveEditOverNewer, saveEditAsNew,
    setPinned: (id: string, on: boolean) => setFlag(id, 'pinned', on),
    setArchived: (id: string, on: boolean) => setFlag(id, 'archived', on),
    remove,
  };
}

export type NotesStore = ReturnType<typeof createNotesStore>;

export const notesStore = createNotesStore();

export function useNotes(): PadState {
  return useSyncExternalStore(notesStore.subscribe, notesStore.getState);
}
