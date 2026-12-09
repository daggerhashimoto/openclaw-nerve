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
    for (const key of ['agent:hermes:main', 'agent:hermes:a', 'agent:hermes:b']) {
      state.putSession({ key, sessionId: key, lineageRootId: key, hermesSessionKey: null, createdBySidecar: false, lastBoundRowId: 0, updatedAt: 0 });
    }
    expect(state.allSessions().map((s) => s.key).sort()).toEqual(['agent:hermes:b', 'agent:hermes:main']);
    for (let i = 0; i < 3; i++) state.putRun({ runId: `r${i}`, hermesRunId: 'h', sessionKey: 'k', lastSeq: -1, startedAt: i });
    expect(state.allRuns().map((r) => r.runId)).toEqual(['r1', 'r2']);
    await state.close();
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
