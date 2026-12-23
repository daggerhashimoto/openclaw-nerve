import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notesOf, resetNotes } from './agentNotes';
import { handleMemoryEvent, readMemoryAgain } from './memoryEvents';
import { applyEdit, lineAddress, planChange, type NotesChange } from './notesEdit';
import { parseNotes } from './notesFile';
import { useMemories } from './useMemories';

interface Answer { status?: number; body?: unknown }
type Reply = Answer | Promise<Answer>;

const MEMORY = '## Work\n- Same text\n- Alone\n\n## Home\n- Same text\n';
const OPTIONS = { active: true, from: '2026-10-26' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const notes = (memory: string | null, days: { file: string; content: string }[] = []) => ({
  body: { ok: true, memory, days: days.map((day) => ({ date: day.file.slice(0, 10), ...day })), older: false, daily: 'ok' },
});

describe('useMemories', () => {
  /** What each agent's MEMORY.md reads. */
  let disk: Record<string, string>;
  let reads: string[];
  let writes: { method: string; body: Record<string, unknown> }[];
  /** Answers in place of the usual ones, the first one first. */
  let nextRead: Reply[];
  let nextWrite: Reply[];

  beforeEach(() => {
    disk = { alpha: MEMORY, bravo: '## Other\n- Bravo\n' };
    reads = [];
    writes = [];
    nextRead = [];
    nextWrite = [];
    resetNotes();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const params = new URL(url, 'http://localhost').searchParams;
      let reply: Reply;
      if (init?.method) {
        const body = JSON.parse(String(init.body)) as { agentId: string; at: number; baseContent: string; content: string };
        writes.push({ method: init.method, body: { ...body } });
        const wanted = nextWrite.shift();
        if (wanted) reply = wanted;
        else {
          const text = applyEdit(disk[body.agentId], body);
          if (text !== null) disk[body.agentId] = text;
          reply = text === null ? { status: 409, body: { ok: false, error: 'The text changed since you read it' } } : { body: { ok: true, file: null, content: text } };
        }
      } else {
        const agentId = params.get('agentId') ?? '';
        reads.push(agentId);
        reply = nextRead.shift() ?? notes(disk[agentId]);
      }
      const { status = 200, body } = await reply;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const lineIn = (text: string, words: string, title: string) => {
    const file = parseNotes(text);
    const section = file.sections.find((candidate) => candidate.title === title)!;
    return lineAddress(file, section, section.lines.find((line) => line.text === words)!);
  };

  async function opened(agentId = 'alpha') {
    const hook = renderHook(({ agent, active }) => useMemories(agent, { ...OPTIONS, active }), { initialProps: { agent: agentId, active: true } });
    await waitFor(() => expect(hook.result.current.notes).not.toBeNull());
    const save = (change: NotesChange) => hook.result.current.save(null, (text) => planChange(text, change));
    return { ...hook, save };
  }

  it('shows nothing of one agent at another, also when an answer comes late', async () => {
    const { result, rerender } = await opened();
    const late = deferred<Answer>();
    nextRead.push(late.promise);
    act(() => readMemoryAgain());
    await waitFor(() => expect(reads).toEqual(['alpha', 'alpha']));
    rerender({ agent: 'bravo', active: true });
    expect(result.current.notes).toBeNull();
    await waitFor(() => expect(result.current.notes?.memory).toBe(disk.bravo));
    await act(async () => late.resolve(notes('## Late\n')));
    expect(result.current.notes?.memory).toBe(disk.bravo);
    // It is held for the agent it belongs to
    expect(notesOf('alpha').notes?.memory).toBe('## Late\n');
  });

  it('leaves the other agent alone when a save of the first one fails after the switch', async () => {
    const { result, rerender, save } = await opened();
    const late = deferred<Answer>();
    nextWrite.push(late.promise);
    const saving = save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') });
    rerender({ agent: 'bravo', active: true });
    await waitFor(() => expect(result.current.notes?.memory).toBe(disk.bravo));
    late.resolve({ status: 500, body: { ok: false, error: 'Disk full' } });
    expect(await saving).toEqual({ result: 'failed', reason: 'Disk full' });
    expect(result.current.notes?.memory).toBe(disk.bravo);
    expect(result.current.error).toBeNull();
  });

  it('keeps the notes when a reload fails, says why, and saves all the same', async () => {
    const { result, save } = await opened();
    nextRead.push({ status: 500, body: { ok: false, error: 'Could not read MEMORY.md. Try again.' } });
    await act(async () => { await result.current.read(); });
    expect(result.current.error).toBe('Could not read MEMORY.md. Try again.');
    expect(result.current.notes?.memory).toBe(MEMORY);
    await act(async () => { await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') }); });
    expect(result.current.notes?.memory).toBe(MEMORY.replace('- Alone\n', ''));
    await act(async () => { await result.current.read(); });
    expect(result.current.error).toBeNull();
  });

  it('forgets the line in the section that is named, not the first one that reads so', async () => {
    const { result, save } = await opened();
    await act(async () => { await save({ kind: 'forget', line: lineIn(MEMORY, 'Same text', 'Home') }); });
    expect(result.current.notes?.memory).toBe('## Work\n- Same text\n- Alone\n\n## Home\n');
  });

  it('never lets a read that began before a save replace it, and reads again instead', async () => {
    const { result, save } = await opened();
    const old = deferred<Answer>();
    nextRead.push(old.promise);
    let reading!: Promise<void>;
    act(() => { reading = result.current.read(); });
    await act(async () => { await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') }); });
    const before = reads.length;
    await act(async () => {
      old.resolve(notes(MEMORY));
      await reading;
    });
    expect(result.current.notes?.memory).toBe(MEMORY.replace('- Alone\n', ''));
    expect(reads.length).toBe(before + 1);
  });

  it('takes the newest of two reads, whichever answers first', async () => {
    const { result } = await opened();
    const [first, second] = [deferred<Answer>(), deferred<Answer>()];
    nextRead.push(first.promise, second.promise);
    act(() => { void result.current.read(); void result.current.read(); });
    await act(async () => second.resolve(notes('## Newer\n')));
    await act(async () => first.resolve(notes('## Older\n')));
    expect(result.current.notes?.memory).toBe('## Newer\n');
  });

  it('does not bring back a line that is gone when the answer to its save cannot be read', async () => {
    const { result, save } = await opened();
    nextWrite.push({ body: '{"ok":tr' });
    disk.alpha = MEMORY.replace('- Alone\n', '');
    let write;
    await act(async () => { write = await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') }); });
    expect(write).toMatchObject({ result: 'saved' });
    expect(result.current.notes?.memory).toBe(disk.alpha);
  });

  it('says that nothing was written when the answer got lost and the file reads as before', async () => {
    const { result, save } = await opened();
    const lost = deferred<Answer>();
    nextWrite.push(lost.promise);
    const saving = save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') });
    lost.reject(new TypeError('Failed to fetch'));
    expect(await saving).toEqual({ result: 'failed', reason: 'Failed to fetch' });
    expect(result.current.notes?.memory).toBe(MEMORY);
  });

  it('gives up when the file never stops changing', async () => {
    const { save } = await opened();
    nextWrite.push(...Array.from({ length: 8 }, () => ({ status: 409, body: { ok: false, error: 'The text changed since you read it' } })));
    expect(await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') })).toEqual({ result: 'failed', reason: 'The file keeps changing.' });
    expect(writes.length).toBeLessThan(6);
  });

  it('draws nothing again when an own save comes back as an event', async () => {
    const { result, save } = await opened();
    await act(async () => { await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') }); });
    const before = result.current;
    await act(async () => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha', file: 'MEMORY.md' }, ts: 1 }); });
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => {});
    expect(result.current).toBe(before);
  });

  it('reads when this agent’s notes change, whoever’s chat is open, and not for another one', async () => {
    const { result } = await opened();
    disk.alpha = '## New\n';
    await act(async () => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'bravo' }, ts: 1 }); });
    await act(async () => { handleMemoryEvent({ event: 'file.changed', data: { agentId: 'alpha', path: 'x' }, ts: 1 }); });
    expect(reads).toEqual(['alpha']);
    await act(async () => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: 1 }); });
    await waitFor(() => expect(result.current.notes?.memory).toBe('## New\n'));
  });

  it('knows when somebody else changed a file, and takes no own save for that', async () => {
    const { result, save } = await opened();
    await act(async () => { await save({ kind: 'forget', line: lineIn(MEMORY, 'Alone', 'Work') }); });
    await act(async () => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: 7 }); });
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(result.current.changedAt.size).toBe(0);
    disk.alpha = '## New\n';
    await act(async () => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: 8 }); });
    // The second event in a row waits for its turn
    await waitFor(() => expect(result.current.changedAt.get(null)).toBe(8), { timeout: 4000 });
    disk.alpha = '## Newer\n';
    await act(async () => { await result.current.read(); });
    expect(result.current.changedAt.get(null)).toBeNull();
  });

  it('asks for nothing while the tab or the page is out of view, and reads once on the way back', async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const { rerender } = renderHook(({ active }) => useMemories('alpha', { ...OPTIONS, active }), { initialProps: { active: true } });
    await pass(0);
    expect(reads).toHaveLength(1);
    await pass(60_000);
    expect(reads).toHaveLength(2);

    rerender({ active: false });
    act(() => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: 1 }); readMemoryAgain(); });
    await pass(10 * 60_000);
    expect(reads).toHaveLength(2);
    rerender({ active: true });
    await pass(0);
    expect(reads).toHaveLength(3);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await pass(10 * 60_000);
    expect(reads).toHaveLength(3);
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await pass(0);
    expect(reads).toHaveLength(4);
  });

  it('follows an agent that writes all the time at a slower pace, and ends with what it wrote last', async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const { result } = renderHook(() => useMemories('alpha', OPTIONS));
    await pass(0);
    for (let i = 0; i < 20; i++) {
      disk.alpha = `## Note ${i}\n`;
      act(() => { handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'alpha' }, ts: i }); });
      await pass(500);
    }
    await pass(2000);
    expect(reads.length).toBeLessThan(9);
    expect(result.current.notes?.memory).toBe('## Note 19\n');
  });

  it('goes on asking for the oldest day that was asked for', async () => {
    const { result } = await opened();
    await act(async () => { await result.current.read('2026-08-01'); });
    await act(async () => { await result.current.read(); });
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), 'http://localhost').searchParams.get('from'));
    expect(asked).toEqual(['2026-10-26', '2026-08-01', '2026-08-01']);
  });

  it('knows a gateway that does not offer notes', async () => {
    nextRead.push({ body: { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', memory: null, days: [], daily: 'unavailable' } });
    const { result } = renderHook(() => useMemories('alpha', OPTIONS));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.notes).toBeNull();
  });
});
