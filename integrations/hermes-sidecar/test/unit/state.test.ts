import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/log.js';
import { readJsonFile, writeFileAtomic } from '../../src/state/atomic.js';
import { SidecarState, STATE_FILE, type SendRecord } from '../../src/state/store.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('state-unit');
});
afterEach(async () => {
  await removeDir(dir);
});

function send(key: string, overrides: Partial<SendRecord> = {}): SendRecord {
  return {
    key, sessionKey: 'agent:hermes:main', sessionId: 's1', hermesRunId: null, textDigest: 'd'.repeat(32), pendingText: null,
    status: 'completed', createdAt: 1, endedAt: 2, userRowId: null, lastRowId: null, terminalRowId: null, ...overrides,
  };
}

describe('atomic files', () => {
  it('writes through a temp file with private permissions and reads it back', async () => {
    const file = path.join(dir, 'x.json');
    await writeFileAtomic(file, '{"a":1}');
    expect(await readJsonFile(file)).toEqual({ kind: 'ok', value: { a: 1 } });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(await readJsonFile(path.join(dir, 'missing.json'))).toEqual({ kind: 'missing' });
  });

  it('moves a file that does not parse aside instead of losing it', async () => {
    const file = path.join(dir, 'x.json');
    await fs.writeFile(file, '{"a":');
    const read = await readJsonFile(file);
    expect(read.kind).toBe('corrupt');
    expect(await fs.readFile((read as { movedTo: string }).movedTo, 'utf8')).toBe('{"a":');
  });
});

describe('SidecarState', () => {
  it('round-trips the three tables through a restart', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger, debounceMs: 5 });
    state.putSession({ key: 'agent:hermes:main', sessionId: 's1', lineageRootId: 's0', hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 7, updatedAt: 0 });
    state.putSend(send('k1', { status: 'running', hermesRunId: 'run_1', userRowId: 5 }));
    state.putRun({ runId: 'k1', hermesRunId: 'run_1', sessionKey: 'agent:hermes:main', lastSeq: 3, startedAt: 9 });
    await state.close();
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    const again = await SidecarState.open(dir, { log: silentLogger });
    expect(again.session('agent:hermes:main')).toMatchObject({ sessionId: 's1', lineageRootId: 's0', lastBoundRowId: 7, createdBySidecar: true });
    expect(again.sessionByHermesId('s0')?.key).toBe('agent:hermes:main');
    expect(again.send('k1')).toMatchObject({ status: 'running', hermesRunId: 'run_1', userRowId: 5 });
    expect(again.run('k1')).toMatchObject({ lastSeq: 3, startedAt: 9 });
    await again.close();
  });

  it('survives a torn or foreign file: corrupt is moved aside, malformed entries are dropped', async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, STATE_FILE), JSON.stringify({
      version: 1,
      sessions: { good: { sessionId: 's' }, '': { sessionId: 'x' } },
      sends: { ok: { sessionKey: 'k', textDigest: 'd', status: 'weird' }, bad: { sessionKey: 3 } },
      runs: { r: { hermesRunId: 'h' } },
    }));
    const state = await SidecarState.open(dir, { log: silentLogger });
    expect(state.allSessions().map((s) => s.key)).toEqual(['good']);
    expect(state.send('ok')?.status).toBe('lost');
    expect(state.send('bad')).toBeNull();
    expect(state.allRuns()).toEqual([]);
    await state.close();
    await fs.writeFile(path.join(dir, STATE_FILE), '{"version":1,"sessions":{');
    const fresh = await SidecarState.open(dir, { log: silentLogger });
    expect(fresh.allSessions()).toEqual([]);
    expect((await fs.readdir(dir)).some((n) => n.startsWith(`${STATE_FILE}.corrupt-`))).toBe(true);
    await fresh.close();
  });

  it('keeps every table bounded, pruning settled sends and idle sessions first', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger, limits: { maxSends: 3, maxSessions: 2, maxRuns: 2 } });
    state.putSend(send('live', { status: 'running', createdAt: 0 }));
    for (let i = 0; i < 5; i++) state.putSend(send(`s${i}`, { endedAt: 10 + i }));
    expect(state.allSends().map((s) => s.key).sort()).toEqual(['live', 's3', 's4']);
    // The main key does not count; direct keys are evicted oldest first
    for (const key of ['agent:hermes:main', 'agent:hermes:direct:a', 'agent:hermes:direct:b', 'agent:hermes:direct:c']) {
      state.putSession({ key, sessionId: key, lineageRootId: key, hermesSessionKey: null, createdBySidecar: false, lastBoundRowId: 0, updatedAt: 0 });
    }
    expect(state.allSessions().map((s) => s.key).sort()).toEqual(['agent:hermes:direct:b', 'agent:hermes:direct:c', 'agent:hermes:main']);
    // Run records are never dropped (each is a run Hermes holds); the registry says when it is full
    for (let i = 0; i < 2; i++) state.putRun({ runId: `r${i}`, hermesRunId: 'h', sessionKey: 'k', lastSeq: -1, startedAt: i });
    expect(state.hasRoomForRun()).toBe(false);
    state.putRun({ runId: 'r2', hermesRunId: 'h', sessionKey: 'k', lastSeq: -1, startedAt: 2 });
    expect(state.allRuns().map((r) => r.runId)).toEqual(['r0', 'r1', 'r2']);
    await state.close();
  });

  it('keeps the floor, the first request and the prompt digest of a pruned unanswered send through a restart', async () => {
    const posted = { sessionId: 's1', model: 'm1', provider: 'p1', modelOptions: { effort: 'low' } };
    const state = await SidecarState.open(dir, { log: silentLogger, limits: { maxSends: 1 } });
    state.putSend(send('lost', { status: 'lost', lineageRootId: 'root1', floorRowId: 7, postAttempted: true, posted, pendingText: 'hi', endedAt: 1 }));
    state.putSend(send('later', { endedAt: 5 }));
    expect(state.send('lost')).toBeNull();
    const expected = { sessionKey: 'agent:hermes:main', unanswered: true, sessionId: 's1', lineageRootId: 'root1', floorRowId: 7, posted, textDigest: 'd'.repeat(32) };
    expect(state.retiredSend('lost')).toEqual(expected);
    await state.close();
    const again = await SidecarState.open(dir, { log: silentLogger, limits: { maxSends: 1 } });
    expect(again.retiredSend('lost')).toEqual(expected);
    await again.close();
  });

  it('never hands out a reservation order below one it gave before, also after a restart with the clock moved back', async () => {
    const realNow = Date.now;
    try {
      Date.now = () => 2_000_000_000_000;
      const first = await SidecarState.open(dir, { log: silentLogger, debounceMs: 0 });
      const given = first.nextCreatedAt();
      first.putSend(send('k1', { createdAt: given }));
      // Every send gone (pruned or deleted): the order is still kept
      first.deleteSend('k1');
      await first.close();
      Date.now = () => 1_000_000_000_000;
      const second = await SidecarState.open(dir, { log: silentLogger, debounceMs: 0 });
      expect(second.nextCreatedAt()).toBeGreaterThan(given);
      await second.close();
    } finally {
      Date.now = realNow;
    }
  });

  it('evicts only mappings it can rebuild from Hermes, and refuses a new one it cannot when full', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger, limits: { maxSessions: 3 } });
    const put = (key: string) => state.putSession({ key, sessionId: key, lineageRootId: key, hermesSessionKey: null, createdBySidecar: false, lastBoundRowId: 0, updatedAt: 0 });
    put('agent:hermes:custom');
    put('agent:hermes:main');
    for (const id of ['a', 'b', 'c']) put(`agent:hermes:direct:${id}`);
    const keys = state.allSessions().map((s) => s.key);
    expect(keys).toContain('agent:hermes:custom');
    expect(keys).toContain('agent:hermes:main');
    expect(keys.filter((k) => !k.endsWith(':main'))).toHaveLength(3);
    // Each new mapping that cannot be rebuilt evicts a direct one, until none is left
    put('agent:hermes:custom-2');
    put('agent:hermes:custom-3');
    expect(state.allSessions().map((s) => s.key).sort()).toEqual(['agent:hermes:custom', 'agent:hermes:custom-2', 'agent:hermes:custom-3', 'agent:hermes:main']);
    expect(() => put('agent:hermes:custom-4')).toThrow(/full/);
    // A direct key is then not stored (Hermes gives it back when needed), and nothing is refused
    put('agent:hermes:direct:d');
    expect(state.session('agent:hermes:direct:d')).toBeNull();
    expect(state.session('agent:hermes:custom')).not.toBeNull();
    await state.close();
  });

  it('writes one snapshot for a burst of flushes, and a write after a write in progress waits for it', async () => {
    const writes: Array<{ sends: number; release: () => void; done: Promise<void> }> = [];
    let holdNext = true;
    const writer = async (_file: string, data: string) => {
      const sends = Object.keys((JSON.parse(data) as { sends: object }).sends).length;
      let release = () => {};
      const done = new Promise<void>((resolve) => { release = resolve; });
      writes.push({ sends, release, done });
      if (holdNext) {
        holdNext = false;
        await done;
      }
    };
    const state = await SidecarState.open(dir, { log: silentLogger, debounceMs: 1_000, writer });
    for (let i = 0; i < 5; i++) state.putSend(send(`x${i}`));
    const first = Promise.all([state.flush(), state.flush(), state.flush()]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes.map((w) => w.sends)).toEqual([5]);
    // A change while that write is out is written after it, never alongside it
    state.putSend(send('x5'));
    const second = state.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toHaveLength(1);
    writes[0].release();
    await first;
    await second;
    expect(writes.map((w) => w.sends)).toEqual([5, 6]);
    await state.close();
    expect(writes).toHaveLength(2);
  });

  it('writes nothing after close returns, also for a flush asked for while its last write was out', async () => {
    let calls = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached = () => {};
    const lastWriteOut = new Promise<void>((resolve) => { reached = resolve; });
    const writer = async (file: string, data: string) => {
      calls += 1;
      if (calls === 1) {
        reached();
        await held;
      }
      await writeFileAtomic(file, data);
    };
    const state = await SidecarState.open(dir, { log: silentLogger, debounceMs: 1_000, writer });
    state.putSend(send('before-close'));
    const closing = state.close();
    await lastWriteOut;
    // A run's write that lands while close's last write is out
    state.putSend(send('during-close'));
    const late = state.flush();
    release();
    await closing;
    await late;
    const writesAtClose = calls;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(writesAtClose);
    expect(calls).toBe(1);
    const onDisk = await readJsonFile(path.join(dir, STATE_FILE));
    expect(Object.keys((onDisk as { value: { sends: object } }).value.sends)).toEqual(['before-close']);
    // And after close, a flush writes nothing
    state.putSend(send('after-close'));
    await state.flush();
    expect(calls).toBe(1);
  });

  it('writes once for a burst of changes, and serializes writes', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger, debounceMs: 20 });
    for (let i = 0; i < 50; i++) state.putSend(send(`b${i}`));
    await Promise.all([state.flush(), state.flush(), state.flush()]);
    const read = await readJsonFile(path.join(dir, STATE_FILE));
    expect(Object.keys((read as { value: { sends: object } }).value.sends)).toHaveLength(50);
    await state.close();
  });
});
