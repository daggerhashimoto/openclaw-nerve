/** Tests for the notes on this device: none lost, none copied, none overwritten unseen. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer, makeNote } from '@/test/scratchpad-server';
import { clearLocalSensitiveState } from '@/pwa/session';
import { readDraft, writeDraft } from './drafts';
import { createNotesStore, editConflicts, type NotesStore } from './notesStore';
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
      remove: async (id) => { stored.delete(id); },
    } satisfies Outbox,
  };
  return device;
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

    it('does not delete text that changed unseen', async () => {
      const store = await openEdit('Draft');
      server.change({ ...note, text: 'Much longer', version: 2 });
      await store.remove(note.id);
      expect(server.notes).toHaveLength(1);
      expect(texts(store)).toEqual(['Much longer']);
      expect(store.getState().problems[note.id]).toMatch(/not deleted/);
    });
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
