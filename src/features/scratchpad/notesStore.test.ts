/** Tests for the notes on this device: none lost, none copied, none overwritten unseen. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer, makeNote } from '@/test/scratchpad-server';
import { clearLocalSensitiveState } from '@/pwa/session';
import { readDraft, readEdits, readPending, SCRATCHPAD_STORAGE_PREFIX, writeDraft } from './drafts';
import { createNotesStore, editConflicts, saveNotice, type NotesStore } from './notesStore';
import type { Outbox } from './outbox';
import type { OutboxNote } from './types';

/** The device's storage: it outlives a store the way IndexedDB outlives a page. */
function createDevice() {
  const stored = new Map<string, OutboxNote>();
  const device = {
    stored,
    broken: false,
    outbox: {
      all: async () => {
        if (device.broken) throw new Error('blocked');
        return [...stored.values()];
      },
      put: async (note) => {
        if (device.broken) throw new Error('blocked');
        stored.set(note.id, note);
      },
      markRefused: async (id) => {
        if (device.broken) throw new Error('blocked');
        const entry = stored.get(id);
        if (!entry) return false;
        stored.set(id, { ...entry, refused: true });
        return true;
      },
      remove: async (id) => { stored.delete(id); },
    } satisfies Outbox,
  };
  return device;
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

describe('notes store', () => {
  let server: ReturnType<typeof createTestServer>;
  let device: ReturnType<typeof createDevice>;
  let stops: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    server = createTestServer();
    device = createDevice();
    stops = [];
    vi.stubGlobal('fetch', server.fetch);
  });

  afterEach(() => {
    stops.forEach((stop) => stop());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTimeAsync(0);

  async function openPage(load = true): Promise<NotesStore> {
    const store = createNotesStore(device.outbox);
    stops.push(store.start());
    if (load) store.load();
    await settle();
    return store;
  }

  const texts = (store: NotesStore) => store.getState().notes.map((note) => note.text);

  function holdPosts() {
    const pause = gate();
    vi.stubGlobal('fetch', async (...args: Parameters<typeof server.fetch>) => {
      const response = await server.fetch(...args);
      if (args[1]?.method === 'POST') await pause.wait;
      return response;
    });
    return pause.release;
  }

  function holdWrites() {
    const pause = gate();
    const put = device.outbox.put;
    device.outbox.put = async (entry) => {
      await pause.wait;
      await put(entry);
    };
    return pause.release;
  }

  it('joins a reopened draft save until storage commits, not a subsequent new draft', async () => {
    const store = await openPage();
    const release = holdWrites();
    const first = store.capture('One');
    const reopened = store.capture('One');
    const separate = store.capture('Another', 'edit-id');
    await settle();
    expect(store.getState().savedId).toBeNull();
    expect(server.sent('POST')).toEqual([]);
    release();
    expect(await Promise.all([first, reopened, separate])).toEqual([true, true, true]);
    await settle();
    expect(texts(store)).toEqual(['One', 'Another']);
    await store.capture('One');
    await settle();
    expect(texts(store)).toEqual(['One', 'Another', 'One']);
    expect(new Set(server.notes.map((note) => note.id)).size).toBe(3);
  });

  it('distinguishes a device save, a refusal and a confirmed save in the notice', async () => {
    const store = await openPage();
    server.replyWith = () => new Response(null, { status: 413 });
    const release = holdPosts();
    await store.capture('Keep');
    await settle();
    expect(store.getState().outbox[0].delivery).toBe('pending');
    expect(saveNotice(store.getState())).toBe('Saved on this device.');
    release();
    await settle();
    expect(store.getState().outbox[0].delivery).toBe('refused');
    expect(saveNotice(store.getState())).toBe('Nerve did not accept this note.');
    server.replyWith = null;
    await store.resend(store.getState().outbox[0].id);
    expect(saveNotice(store.getState())).toBe('Note saved.');
  });

  it.each([true, false])('ignores late writes after sign-out (restarted: %s)', async (restart) => {
    const store = await openPage();
    const release = holdWrites();
    const saving = store.capture('Private');
    stops.pop()!();
    if (restart) {
      stops.push(store.start());
      await settle();
    }
    release();
    await saving;
    await settle();
    expect(store.getState()).toMatchObject({ outbox: [], savedId: null });
    expect(vi.getTimerCount()).toBe(0);
    expect(device.stored.size).toBe(1);
    expect(server.sent('POST')).toEqual([]);
  });

  it('ignores a previous session’s direct send before clearing pending state', async () => {
    device.broken = true;
    const store = await openPage();
    const release = holdPosts();
    const saving = store.capture('Private');
    await settle();
    const pending = readPending('draft');
    expect(pending).not.toBeNull();
    stops.pop()!();
    stops.push(store.start());
    release();
    expect(await saving).toBe(false);
    expect(readPending('draft')).toEqual(pending);
    expect(store.getState()).toMatchObject({ notes: [], savedId: null });
  });

  it('saves a note and forgets its own copy only once the server has it', async () => {
    const store = await openPage();
    expect(await store.capture('  Buy milk\n')).toBe(true);
    expect([...device.stored.values()].map((note) => note.text)).toEqual(['Buy milk']);
    await settle();
    expect(texts(store)).toEqual(['Buy milk']);
    expect(store.getState().outbox).toEqual([]);
    expect(device.stored.size).toBe(0);
  });

  it('keeps notes written offline and sends each once, in order, on reconnect', async () => {
    server.online = false;
    const store = await openPage();
    await store.capture('First');
    await vi.advanceTimersByTimeAsync(10);
    await store.capture('Second');
    await settle();
    expect(store.getState().outbox.map(({ text, waiting }) => [text, waiting])).toEqual([['First', true], ['Second', true]]);

    server.online = true;
    window.dispatchEvent(new Event('online'));
    store.handleReconnect();
    await settle();
    expect(server.notes.map((note) => note.text)).toEqual(['First', 'Second']);
    expect(server.sent('POST')).toHaveLength(2);
    expect(store.getState().outbox).toEqual([]);
    expect(texts(store)).toEqual(['First', 'Second']);
  });

  it('keeps the time a note was written, not the time it was sent', async () => {
    server.online = false;
    const store = await openPage();
    const writtenAt = Date.now();
    await store.capture('Offline');
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    server.online = true;
    store.handleReconnect();
    await settle();
    expect(server.notes[0].createdAt).toBe(writtenAt);
  });

  it('makes one note when the server saved it but the answer was lost', async () => {
    const store = await openPage();
    server.loseAnswers = true;
    await store.capture('Once');
    await settle();
    expect(store.getState().outbox).toMatchObject([{ text: 'Once', waiting: true }]);
    server.loseAnswers = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.sent('POST')).toHaveLength(2);
    expect(server.notes).toHaveLength(1);
    expect(texts(store)).toEqual(['Once']);
    expect(device.stored.size).toBe(0);
  });

  it('flushes another tab’s outbox entry when this empty tab becomes visible', async () => {
    const store = await openPage();
    await device.outbox.put({ id: 'other-tab', text: 'Shared', createdAt: 100 });
    expect(store.getState().outbox).toEqual([]);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(texts(store)).toEqual(['Shared']);
    expect(device.stored.size).toBe(0);
  });

  it('sends what a closed page left behind', async () => {
    server.online = false;
    const before = await openPage();
    await before.capture('Written, then closed');
    await settle();
    stops.pop()!();
    server.online = true;
    const store = await openPage();
    expect(texts(store)).toEqual(['Written, then closed']);
    expect(device.stored.size).toBe(0);
  });

  it('makes one note when two tabs send the same outbox', async () => {
    server.online = false;
    const first = await openPage();
    await first.capture('Shared outbox');
    const second = await openPage();
    server.online = true;
    first.handleReconnect();
    second.handleReconnect();
    await settle();
    expect(server.notes).toHaveLength(1);
    expect(texts(first)).toEqual(['Shared outbox']);
    expect(texts(second)).toEqual(['Shared outbox']);
  });

  it('does not restore a refused note deleted in another tab before a late refusal', async () => {
    const first = await openPage();
    server.replyWith = () => new Response(null, { status: 413 });
    const release = holdPosts();
    await first.capture('Shared');
    await settle();
    const id = first.getState().outbox[0].id;
    vi.stubGlobal('fetch', server.fetch);
    const second = await openPage(false);
    expect(server.sent('POST')).toHaveLength(2);
    expect(device.stored.get(id)?.refused).toBe(true);
    await second.remove(id);
    expect(device.stored.has(id)).toBe(false);
    release();
    await settle();
    expect(device.stored.has(id)).toBe(false);
    expect(first.getState().outbox).toEqual([]);
    expect((await openPage(false)).getState().outbox).toEqual([]);
  });

  it('does not take a strange 200 for a saved note', async () => {
    const store = await openPage();
    server.replyWith = () => new Response('<h1>Hotel Wi-Fi</h1>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    await store.capture('Keep me');
    await settle();
    expect(device.stored.size).toBe(1);
    server.replyWith = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.notes.map((note) => note.text)).toEqual(['Keep me']);
  });

  it('honours Retry-After across a queued capture, a reconnect and a visibility change', async () => {
    const store = await openPage();
    const release = holdPosts();
    server.replyWith = () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    await store.capture('First');
    await settle();
    expect(server.sent('POST')).toHaveLength(1);
    await store.capture('Second');
    server.replyWith = null;
    release();
    await settle();
    expect(server.sent('POST')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    store.handleReconnect();
    document.dispatchEvent(new Event('visibilitychange'));
    await store.capture('Third');
    await vi.advanceTimersByTimeAsync(19_999);
    expect(server.sent('POST')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts(store)).toEqual(['First', 'Second', 'Third']);
  });

  it('does not bypass Retry-After when a device write stalls and later commits', async () => {
    const store = await openPage();
    server.replyWith = () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    await store.capture('First');
    await settle();
    server.replyWith = null;
    const release = holdWrites();
    const saving = store.capture('Second');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await saving).toBe(false);
    release();
    await settle();
    store.handleReconnect();
    expect(await store.capture('Second')).toBe(true);
    await vi.advanceTimersByTimeAsync(27_999);
    expect(server.sent('POST')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts(store)).toEqual(['First', 'Second']);
  });

  it('reuses the draft ID after a timed-out device write and a refused direct send', async () => {
    const store = await openPage();
    const release = holdWrites();
    server.replyWith = () => new Response(null, { status: 413 });
    writeDraft('Once');
    const saving = store.capture(readDraft());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await saving).toBe(false);
    const id = server.sent('POST')[0].body.id;
    release();
    await settle();
    stops.pop()!();
    server.replyWith = null;
    const reloaded = await openPage();
    expect(server.notes.map((note) => note.id)).toEqual([id]);
    expect(await reloaded.capture(readDraft())).toBe(true);
    await settle();
    expect(server.notes.map((note) => note.id)).toEqual([id]);
    expect(readPending('draft')).toBeNull();
  });

  it('drains notes queued during a successful send without waiting for backoff', async () => {
    const store = await openPage();
    const release = holdPosts();
    await store.capture('First');
    await settle();
    await store.capture('Second');
    release();
    await settle();
    expect(texts(store)).toEqual(['First', 'Second']);
  });

  it.each(['stalled', 'rejected'])('retries a %s outbox read without another trigger', async (failure) => {
    await device.outbox.put(makeNote({ text: 'Waiting' }));
    const read = vi.spyOn(device.outbox, 'all');
    if (failure === 'stalled') read.mockImplementationOnce(() => new Promise(() => {}));
    else read.mockRejectedValueOnce(new Error('busy'));
    const store = await openPage();
    await vi.advanceTimersByTimeAsync(failure === 'stalled' ? 6_999 : 4_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts(store)).toEqual(['Waiting']);
  });

  it('does not let a stalled cleanup block later notes', async () => {
    const store = await openPage();
    vi.spyOn(device.outbox, 'remove').mockImplementationOnce(() => new Promise(() => {}));
    await store.capture('First');
    await settle();
    await store.capture('Second');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(texts(store)).toEqual(['First', 'Second']);
  });

  it('keeps a failed edit warning when cleanup of the confirmed note finishes', async () => {
    const store = await openPage();
    const cleanup = gate();
    const remove = device.outbox.remove;
    vi.spyOn(device.outbox, 'remove').mockImplementationOnce(async (id) => {
      await cleanup.wait;
      await remove(id);
    });
    await store.capture('First');
    await settle();
    const id = store.getState().notes[0].id;
    store.startEdit(id);
    store.changeEdit(id, 'Second');
    server.online = false;
    await store.saveEdit(id);
    expect(store.getState().problems[id]).toMatch(/Could not save/);
    cleanup.release();
    await settle();
    expect(store.getState().outbox).toEqual([]);
    expect(store.getState().edits[id].text).toBe('Second');
    expect(store.getState().problems[id]).toMatch(/Could not save/);
  });

  it('bounds the refusal and manual retry writes without claiming a failed retry succeeded', async () => {
    const store = await openPage();
    const release = holdPosts();
    server.replyWith = () => new Response(null, { status: 413 });
    await store.capture('Refused');
    await settle();
    const id = store.getState().outbox[0].id;
    vi.spyOn(device.outbox, 'markRefused').mockImplementationOnce(() => new Promise(() => {}));
    release();
    server.replyWith = null;
    await settle();
    await store.capture('Next');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(texts(store)).toEqual(['Next']);
    vi.spyOn(device.outbox, 'put').mockImplementationOnce(() => new Promise(() => {}));
    const retry = store.resend(id);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.getState().problems[id]).toMatch(/Try again/);
    await retry;
    await store.resend(id);
    expect(texts(store)).toEqual(['Next', 'Refused']);
  });

  it.each(['rejected', 'stalled'])('keeps a refused note visible after a %s device delete until retry succeeds', async (failure) => {
    const note = makeNote({ text: 'Keep until deleted' });
    await device.outbox.put({ ...note, refused: true });
    const store = await openPage();
    const remove = vi.spyOn(device.outbox, 'remove');
    if (failure === 'stalled') remove.mockImplementationOnce(() => new Promise(() => {}));
    else remove.mockRejectedValueOnce(new Error('busy'));
    const deleting = store.remove(note.id);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.getState().outbox).toMatchObject([{ id: note.id, refused: true }]);
    expect(store.getState().problems[note.id]).toMatch(/Try again/);
    await deleting;
    await store.remove(note.id);
    expect(store.getState()).toMatchObject({ outbox: [], problems: {} });
    expect(device.stored.size).toBe(0);
  });

  it('waits as long as the rate limit asks', async () => {
    const store = await openPage();
    server.replyWith = () => new Response('Too many requests', { status: 429, headers: { 'Retry-After': '30' } });
    await store.capture('Later');
    await settle();
    server.replyWith = null;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(server.notes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.notes).toHaveLength(1);
  });

  it('holds a note the server refuses, without blocking the ones behind it', async () => {
    const store = await openPage();
    server.replyWith = () => {
      server.replyWith = null;
      return Response.json({ error: 'validation_error' }, { status: 400 });
    };
    await store.capture('Refused');
    await store.capture('Fine');
    await settle();
    expect(server.notes.map((note) => note.text)).toEqual(['Fine']);
    expect(store.getState().outbox).toMatchObject([{ text: 'Refused', refused: true }]);
    await store.resend(store.getState().outbox[0].id);
    expect(server.notes.map((note) => note.text)).toEqual(['Fine', 'Refused']);
  });

  it('drops a waiting note that was saved and then deleted elsewhere', async () => {
    const store = await openPage();
    server.loseAnswers = true;
    await store.capture('Short life');
    await settle();
    server.loseAnswers = false;
    store.handleServerEvent(server.change({ deletedId: server.notes[0].id }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.notes).toEqual([]);
    expect(store.getState()).toMatchObject({ notes: [], outbox: [] });
  });

  it('rejects overlong text before it reaches the outbox', async () => {
    const store = await openPage();
    expect(await store.capture('x'.repeat(20_001))).toBe(false);
    expect(device.stored.size).toBe(0);
    expect(server.sent('POST')).toEqual([]);
  });

  describe('without device storage', () => {
    it('reuses a draft ID after a lost answer and reload, but not after success', async () => {
      device.broken = true;
      const first = await openPage();
      writeDraft('Once');
      server.loseAnswers = true;
      expect(await first.capture(readDraft())).toBe(false);
      stops.pop()!();
      server.loseAnswers = false;
      const retry = await openPage();
      expect(await retry.capture(readDraft())).toBe(true);
      expect(server.sent('POST')[1].body.id).toBe(server.sent('POST')[0].body.id);
      expect(server.notes).toHaveLength(1);
      const next = await openPage();
      expect(await next.capture('Once')).toBe(true);
      expect(server.notes).toHaveLength(2);
    });

    it('forgets a pending ID after a definite refusal or sign-out', async () => {
      device.broken = true;
      const store = await openPage();
      server.replyWith = () => Response.json({ error: 'validation_error' }, { status: 400 });
      expect(await store.capture('Once')).toBe(false);
      server.replyWith = null;
      server.loseAnswers = true;
      expect(await store.capture('Once')).toBe(false);
      expect(server.sent('POST')[1].body.id).not.toBe(server.sent('POST')[0].body.id);
      stops.pop()!();
      clearLocalSensitiveState();
      const next = await openPage();
      server.loseAnswers = false;
      expect(await next.capture('Once')).toBe(true);
      expect(server.notes).toHaveLength(2);
    });

    it('waits for the server before it calls a note saved', async () => {
      device.broken = true;
      const store = await openPage();
      expect(await store.capture('Private window')).toBe(true);
      expect(server.notes).toHaveLength(1);
    });

    it('says a failed save failed, and trying again does not make a second note', async () => {
      device.broken = true;
      const store = await openPage();
      server.loseAnswers = true;
      expect(await store.capture('Private window')).toBe(false);
      server.loseAnswers = false;
      expect(await store.capture('Private window')).toBe(true);
      expect(server.notes).toHaveLength(1);
    });
  });

  describe('live changes', () => {
    it('catches up on first subscription after a read, leaving unopened Notes idle', async () => {
      const store = await openPage(false);
      const idle = await openPage(false);
      store.load();
      await settle();
      server.change(makeNote({ text: 'Before subscription' }));
      const connected = { event: 'connected', data: {} };
      store.handleServerEvent(connected);
      idle.handleServerEvent(connected);
      await settle();
      expect(texts(store)).toEqual(['Before subscription']);
      expect(idle.getState().status).toBe('idle');
      expect(server.sent('GET')).toHaveLength(2);
    });

    it('queues a catch-up read when reconnect overtakes the first read', async () => {
      const store = await openPage(false);
      store.load();
      server.change(makeNote({ text: 'During read' }));
      store.handleReconnect();
      await settle();
      expect(texts(store)).toEqual(['During read']);
      expect(server.sent('GET')).toHaveLength(2);
    });

    it('retries a failed reconnect read with backoff until the list is current', async () => {
      const store = await openPage();
      server.change(makeNote({ text: 'While away' }));
      server.replyWith = () => new Response(null, { status: 503 });
      store.handleReconnect();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(store.getState().status).toBe('ready');
      expect(server.sent('GET')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(server.sent('GET')).toHaveLength(3);
      server.replyWith = null;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(texts(store)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(texts(store)).toEqual(['While away']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.sent('GET')).toHaveLength(4);
    });

    it('cancels a pending read retry on a newer refresh or sign-out', async () => {
      const store = await openPage();
      server.replyWith = () => new Response(null, { status: 503 });
      store.handleReconnect();
      await settle();
      server.replyWith = null;
      store.handleReconnect();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(server.sent('GET')).toHaveLength(3);
      server.replyWith = () => new Response(null, { status: 503 });
      store.handleReconnect();
      await settle();
      stops.pop()!();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.sent('GET')).toHaveLength(4);
    });

    it.each([false, true])('keeps a confirmed create visible after a failed load (blocked storage: %s)', async (broken) => {
      device.broken = broken;
      server.reset([makeNote({ text: 'Older' })]);
      server.online = false;
      const store = await openPage();
      server.online = true;
      expect(await store.capture('New')).toBe(true);
      await settle();
      expect(store.getState()).toMatchObject({ status: 'failed', outbox: [] });
      expect(texts(store)).toEqual(['New']);
      store.load();
      await settle();
      expect(store.getState().status).toBe('ready');
      expect(texts(store)).toEqual(['Older', 'New']);
    });

    it('keeps a note deleted here gone when an answer of the same revision arrives before the list', async () => {
      server.reset([]);
      server.online = false;
      const store = await openPage();
      server.online = true;
      expect(await store.capture('First')).toBe(true);
      await settle();
      const [note] = store.getState().notes;
      const confirmedAt = server.revision;
      await store.remove(note.id, note.version);
      await settle();
      expect(texts(store)).toEqual([]);
      // Another tab replays the create; its answer still reports the note as confirmed.
      await device.outbox.put({ id: note.id, text: note.text, createdAt: note.createdAt });
      server.replyWith = () => {
        server.replyWith = null;
        return Response.json({ note, revision: confirmedAt, changed: false });
      };
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(texts(store)).toEqual([]);
      expect(store.getState().status).toBe('failed');
    });

    it.each(['edited', 'deleted'])('keeps a note %s by a newer event when an older answer arrives before the list', async (kind) => {
      server.reset([]);
      server.online = false;
      const store = await openPage();
      server.online = true;
      expect(await store.capture('First')).toBe(true);
      await settle();
      const [note] = store.getState().notes;
      const confirmedAt = server.revision;
      store.handleServerEvent(server.change(kind === 'edited' ? { ...note, text: 'Newest', version: 2 } : { deletedId: note.id }));
      const expected = kind === 'edited' ? ['Newest'] : [];
      expect(texts(store)).toEqual(expected);
      // Another tab replays the create; its answer reports the note as it was before that event.
      await device.outbox.put({ id: note.id, text: note.text, createdAt: note.createdAt });
      server.replyWith = () => {
        server.replyWith = null;
        return Response.json({ note, revision: confirmedAt, changed: false });
      };
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(server.sent('POST')).toHaveLength(2);
      expect(texts(store)).toEqual(expected);
      expect(store.getState().status).toBe('failed');
    });

    it.each(['POST', 'PATCH'])('does not consume another note’s event on an unchanged %s', async (method) => {
      const note = makeNote({ text: 'Existing' });
      server.reset([note]);
      if (method === 'POST') await device.outbox.put({ ...note, refused: true });
      const store = await openPage();
      const event = server.change(makeNote({ text: 'Other' }));
      if (method === 'POST') {
        await store.resend(note.id);
      } else {
        server.replyWith = () => {
          server.replyWith = null;
          return Response.json({ note, revision: server.revision, changed: false });
        };
        await store.setPinned(note.id, false);
      }
      await settle();
      expect(server.sent(method)).toHaveLength(1);
      expect(server.sent('GET')).toHaveLength(2);
      expect(texts(store)).toEqual(['Existing', 'Other']);
      store.handleServerEvent(event);
      expect(texts(store)).toEqual(['Existing', 'Other']);
    });

    it('still applies a delayed event if the read after an unchanged PATCH fails', async () => {
      const note = makeNote({ text: 'Existing' });
      server.reset([note]);
      const store = await openPage();
      const event = server.change(makeNote({ text: 'Delayed' }));
      server.replyWith = () => {
        server.replyWith = () => new Response(null, { status: 503 });
        return Response.json({ note, revision: server.revision, changed: false });
      };
      await store.setPinned(note.id, false);
      await settle();
      store.handleServerEvent(event);
      expect(texts(store)).toEqual(['Existing', 'Delayed']);
    });

    it('accepts a new POST and a changed PATCH in order without another read', async () => {
      const store = await openPage();
      await store.capture('Mine');
      await settle();
      const note = server.notes[0];
      server.replyWith = () => Response.json({ note: { ...note, pinned: true }, revision: 2, changed: true });
      await store.setPinned(note.id, true);
      await settle();
      expect(store.getState().notes[0].pinned).toBe(true);
      expect(server.sent('GET')).toHaveLength(1);
    });

    it('applies the next change in line without reading the list again', async () => {
      const store = await openPage();
      store.handleServerEvent(server.change(makeNote({ text: 'From the phone' })));
      expect(texts(store)).toEqual(['From the phone']);
      store.handleServerEvent(server.change({ deletedId: server.notes[0].id }));
      expect(texts(store)).toEqual([]);
      expect(server.sent('GET')).toHaveLength(1);
    });

    it('reads the list again after a gap', async () => {
      const store = await openPage();
      server.change(makeNote({ text: 'Missed' }));
      store.handleServerEvent(server.change(makeNote({ text: 'Seen' })));
      await settle();
      expect(texts(store).sort()).toEqual(['Missed', 'Seen']);
    });

    it('does not lose a change that overtakes the first read', async () => {
      const store = await openPage(false);
      store.load();
      store.handleServerEvent(server.change(makeNote({ text: 'Just in time' })));
      await settle();
      expect(texts(store)).toEqual(['Just in time']);
      expect(server.sent('GET')).toHaveLength(2);
    });

    it('follows the server when its file was replaced and revisions start over', async () => {
      const store = await openPage();
      for (let i = 0; i < 3; i += 1) store.handleServerEvent(server.change(makeNote()));
      const restored = makeNote({ text: 'From the backup' });
      server.reset([restored]);
      store.handleReconnect();
      await settle();
      expect(texts(store)).toEqual(['From the backup']);
      store.handleServerEvent(server.change(makeNote({ text: 'After it' })));
      expect(texts(store)).toEqual(['From the backup', 'After it']);
    });

    it('says the notes could not be read, and reads them on reconnect', async () => {
      server.replyWith = () => Response.json({ error: 'store_unreadable' }, { status: 503 });
      const store = await openPage();
      expect(store.getState().status).toBe('unreadable');
      server.replyWith = null;
      store.handleReconnect();
      await settle();
      expect(store.getState().status).toBe('ready');
    });
  });

  describe('editing', () => {
    const note = makeNote({ text: 'Draft' });

    async function openEdit(text: string) {
      server.reset([note]);
      const store = await openPage();
      store.startEdit(note.id);
      store.changeEdit(note.id, text);
      return store;
    }

    it('keeps both texts when the note changed on another device, and saves over it only when told', async () => {
      const store = await openEdit('Mine');
      store.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 }));
      await store.saveEdit(note.id);
      const { notes, edits } = store.getState();
      expect(server.notes[0].text).toBe('Theirs');
      expect(edits[note.id].text).toBe('Mine');
      expect(editConflicts(edits[note.id], notes[0])).toBe(true);

      await store.saveEditOverNewer(note.id);
      expect(server.notes[0].text).toBe('Mine');
      expect(store.getState().edits).toEqual({});
    });

    it('preserves conflict state and Keep both when saveEditOverNewer fails, even across a reload', async () => {
      const store = await openEdit('Mine');
      store.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 }));
      server.online = false;

      await store.saveEditOverNewer(note.id);
      expect(store.getState().problems[note.id]).toMatch(/Could not save/);
      expect(store.getState().edits[note.id]).toEqual({ text: 'Mine', baseText: 'Draft', version: 1 });
      expect(editConflicts(store.getState().edits[note.id], store.getState().notes[0])).toBe(true);
      expect(readEdits()[note.id]).toEqual({ text: 'Mine', baseText: 'Draft', version: 1 });

      stops.pop()!();
      server.online = true;
      const reloaded = await openPage();
      expect(editConflicts(reloaded.getState().edits[note.id], reloaded.getState().notes[0])).toBe(true);

      await reloaded.saveEditAsNew(note.id);
      await settle();
      expect(server.notes.map((other) => other.text)).toEqual(['Theirs', 'Mine']);
    });

    it('can still restore the original baseText over a newer remote version', async () => {
      const store = await openEdit('Draft');
      store.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 }));
      await store.saveEditOverNewer(note.id);
      expect(server.notes[0]).toMatchObject({ text: 'Draft', version: 3 });
      expect(store.getState().edits).toEqual({});
    });

    it('learns of a conflict from the refused save when the event never came', async () => {
      const store = await openEdit('Mine');
      server.change({ ...note, text: 'Theirs', version: 2 });
      await store.saveEdit(note.id);
      expect(texts(store)).toEqual(['Theirs']);
      expect(store.getState().edits[note.id].text).toBe('Mine');
    });

    it('can keep both as two notes', async () => {
      const store = await openEdit('Mine');
      store.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 }));
      await store.saveEditAsNew(note.id);
      await settle();
      expect(server.notes.map((other) => other.text)).toEqual(['Theirs', 'Mine']);
      expect(store.getState().edits).toEqual({});
    });

    it('keeps both only once on a double tap and retains text changed during capture', async () => {
      const store = await openEdit('Mine');
      store.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 }));
      const saving = store.saveEditAsNew(note.id);
      const again = store.saveEditAsNew(note.id);
      store.changeEdit(note.id, 'Mine, and more');
      await Promise.all([saving, again]);
      await settle();
      expect(server.notes.map((other) => other.text)).toEqual(['Theirs', 'Mine']);
      expect(store.getState().edits[note.id].text).toBe('Mine, and more');
      expect(store.getState().busy).toEqual({});
    });

    it('is not a conflict when the other device only pinned the note', async () => {
      const store = await openEdit('Mine');
      store.handleServerEvent(server.change({ ...note, pinned: true }));
      await store.saveEdit(note.id);
      expect(server.notes[0]).toMatchObject({ text: 'Mine', pinned: true });
    });

    it('keeps the text when the note was deleted on another device', async () => {
      const store = await openEdit('Mine');
      server.change({ deletedId: note.id });
      await store.saveEdit(note.id);
      expect(store.getState().notes).toEqual([]);
      expect(store.getState().edits[note.id].text).toBe('Mine');
      await store.saveEditAsNew(note.id);
      await settle();
      expect(server.notes.map((other) => other.text)).toEqual(['Mine']);
    });

    it('keeps the text after a failed save and across a reload', async () => {
      const store = await openEdit('Mine');
      server.online = false;
      await store.saveEdit(note.id);
      expect(store.getState().problems[note.id]).toMatch(/Could not save/);
      stops.pop()!();
      expect(store.getState().edits).toEqual({});

      server.online = true;
      const reloaded = await openPage();
      expect(reloaded.getState().edits[note.id].text).toBe('Mine');
      await reloaded.saveEdit(note.id);
      expect(server.notes[0].text).toBe('Mine');
    });

    it('keeps what was typed while the save was on its way', async () => {
      const store = await openEdit('Mine');
      const saving = store.saveEdit(note.id);
      store.changeEdit(note.id, 'Mine, and more');
      await saving;
      expect(store.getState().edits[note.id]).toMatchObject({ text: 'Mine, and more', baseText: 'Mine', version: 2 });
      await store.saveEdit(note.id);
      expect(server.notes[0].text).toBe('Mine, and more');
    });

    it('keeps independent edits from two tabs even when one drops its stale copy', async () => {
      const other = makeNote();
      server.reset([note, other]);
      const first = await openPage();
      const second = await openPage();
      first.startEdit(note.id);
      second.startEdit(other.id);
      first.changeEdit(note.id, 'First');
      second.changeEdit(other.id, 'Second');
      expect(readEdits()).toMatchObject({ [note.id]: { text: 'First' }, [other.id]: { text: 'Second' } });
      first.dropEdit(note.id);
      expect(readEdits()).toMatchObject({ [other.id]: { text: 'Second' } });
      clearLocalSensitiveState();
      expect(readEdits()).toEqual({});
    });

    it('migrates the legacy edit map once without overwriting a newer per-note edit', () => {
      const old = SCRATCHPAD_STORAGE_PREFIX + 'edits';
      const edit = { text: 'Old', baseText: 'Draft', version: 1 };
      localStorage.setItem(old, JSON.stringify({ a: edit, b: edit }));
      localStorage.setItem(SCRATCHPAD_STORAGE_PREFIX + 'edit:a', JSON.stringify({ ...edit, text: 'New' }));
      expect(readEdits()).toEqual({ a: { ...edit, text: 'New' }, b: edit });
      expect(localStorage.getItem(old)).toBeNull();
      expect(readEdits().b).toEqual(edit);
    });

    it('keeps only the undiscarded edit after a partial migration and reload', async () => {
      const old = SCRATCHPAD_STORAGE_PREFIX + 'edits';
      const edit = { text: 'Old', baseText: 'Draft', version: 1 };
      localStorage.setItem(old, JSON.stringify({ a: edit, b: edit }));
      const set = Storage.prototype.setItem;
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (key === SCRATCHPAD_STORAGE_PREFIX + 'edit:b') throw new DOMException('Full', 'QuotaExceededError');
        set.call(this, key, value);
      });
      try {
        const store = await openPage();
        expect(localStorage.getItem(SCRATCHPAD_STORAGE_PREFIX + 'edit:a')).not.toBeNull();
        expect(localStorage.getItem(SCRATCHPAD_STORAGE_PREFIX + 'edit:b')).toBeNull();
        expect(store.getState().edits).toEqual({ a: edit, b: edit });
        store.dropEdit('a');
        stops.pop()!();
      } finally {
        full.mockRestore();
      }
      expect((await openPage()).getState().edits).toEqual({ b: edit });
    });

    it('deletes against the reviewed version even after an event updates the row', async () => {
      const store = await openEdit('Draft');
      const reviewed = store.getState().notes[0].version;
      store.handleServerEvent(server.change({ ...note, text: 'New', version: 2 }));
      await store.remove(note.id, reviewed);
      expect(server.notes).toHaveLength(1);
      expect(texts(store)).toEqual(['New']);
      expect(store.getState().problems[note.id]).toMatch(/not deleted/);
    });

    it('does not delete text that changed unseen', async () => {
      const store = await openEdit('Draft');
      server.change({ ...note, text: 'Much longer', version: 2 });
      await store.remove(note.id, note.version);
      expect(server.notes).toHaveLength(1);
      expect(texts(store)).toEqual(['Much longer']);
      expect(store.getState().problems[note.id]).toMatch(/not deleted/);
    });
  });

  it('clears a failed pin warning when the queued unpin succeeds', async () => {
    const note = makeNote();
    server.reset([note]);
    const store = await openPage();
    server.replyWith = () => {
      server.replyWith = () => Response.json({ note, revision: 0, changed: false });
      return new Response(null, { status: 503 });
    };
    await Promise.all([store.setPinned(note.id, true), store.setPinned(note.id, false)]);
    expect(store.getState().problems).toEqual({});
    expect(store.getState().notes).toEqual([note]);
  });

  it.each(['setPinned', 'setArchived'] as const)('rolls back two failed %s actions to the confirmed note', async (setFlag) => {
    const note = makeNote();
    server.reset([note]);
    const store = await openPage();
    server.online = false;
    await Promise.all([store[setFlag](note.id, true), store[setFlag](note.id, false)]);
    expect(store.getState().notes).toEqual([note]);
    expect(store.getState().problems[note.id]).toMatch(/Could not (unpin|restore)/);
  });

  it.each(['setPinned', 'setArchived'] as const)('keeps the first %s success when the queued reversal fails', async (setFlag) => {
    const note = makeNote();
    server.reset([note]);
    const store = await openPage();
    const confirmed = setFlag === 'setPinned' ? { ...note, pinned: true } : { ...note, archivedAt: 123 };
    server.replyWith = () => {
      server.replyWith = () => new Response(null, { status: 503 });
      return Response.json({ note: confirmed, revision: 1, changed: true });
    };
    const first = store[setFlag](note.id, true);
    const second = store[setFlag](note.id, false);
    await first;
    expect(store.getState().notes).toEqual([note]);
    await second;
    expect(store.getState().notes).toEqual([confirmed]);
    expect(store.getState().problems[note.id]).toMatch(/Could not (unpin|restore)/);
  });

  it('shows a pin at once and takes it back when the server cannot be reached', async () => {
    const note = makeNote();
    server.reset([note]);
    const store = await openPage();
    const pinning = store.setPinned(note.id, true);
    expect(store.getState().notes[0].pinned).toBe(true);
    await pinning;
    server.online = false;
    const archiving = store.setArchived(note.id, true);
    expect(store.getState().notes[0].archivedAt).not.toBeNull();
    await archiving;
    expect(store.getState().notes[0]).toMatchObject({ pinned: true, archivedAt: null });
    expect(store.getState().problems[note.id]).toMatch(/Could not archive/);
  });

  it('leaves no note text in memory after sign-out', async () => {
    server.reset([makeNote({ text: 'secret plan' })]);
    const store = await openPage();
    stops.pop()!();
    expect(JSON.stringify(store.getState())).not.toContain('secret');
  });
});
