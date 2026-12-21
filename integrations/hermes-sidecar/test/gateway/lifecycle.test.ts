/**
 * Start and close, step by step (the order is written down at the top of startSidecar in
 * src/server.ts): a failure at each step of start, a request arriving during start, a stop during
 * start, a close with work in flight, and a second close.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHermesClient, type HermesClient } from '../../src/hermes/client.js';
import { silentLogger, type Logger } from '../../src/log.js';
import { defineGroup } from '../../src/methods/context.js';
import { METHOD_GROUPS } from '../../src/methods/index.js';
import { isStartAborted, startSidecar, type RunningSidecar, type SidecarOptions } from '../../src/server.js';
import { SidecarState } from '../../src/state/store.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { FAST_TIMING, GatewayClient, makeTempDir, removeDir, sleep, TEST_TOKEN, TestStateWriter, testConfig, waitUntil } from '../helpers/harness.js';

const frameLogs = vi.hoisted(() => ({ closed: 0 }));
vi.mock('../../src/protocol/frameLog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/protocol/frameLog.js')>();
  return {
    ...actual,
    openFrameLog: (...args: Parameters<typeof actual.openFrameLog>) => {
      const log = actual.openFrameLog(...args);
      return { ...log, close: async () => { frameLogs.closed += 1; await log.close(); } };
    },
  };
});

const MAIN = 'agent:hermes:main';
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await Promise.resolve(fn()).catch(() => {});
});

async function world(): Promise<{ fake: FakeHermes; stateDir: string }> {
  const fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  const stateDir = await makeTempDir('life');
  cleanup.push(() => removeDir(stateDir), () => fake.close());
  return { fake, stateDir };
}

/** A real Hermes client whose close is counted (and, with `keepOpen`, does nothing: a read held across close then completes). */
function countedClient(fake: FakeHermes, options: { keepOpen?: boolean; onClose?: () => void } = {}): { hermes: HermesClient; closes: () => number } {
  const real = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 5_000 });
  let closes = 0;
  cleanup.push(() => real.close());
  return {
    hermes: { ...real, close: () => { closes += 1; options.onClose?.(); if (!options.keepOpen) real.close(); } },
    closes: () => closes,
  };
}

function start(fake: FakeHermes, stateDir: string, extra: Partial<SidecarOptions> = {}, env: Record<string, string> = {}): Promise<RunningSidecar> {
  return startSidecar({ config: testConfig(fake, stateDir, env), log: silentLogger, timing: FAST_TIMING, env: { ...env }, ...extra });
}

async function connect(sidecar: RunningSidecar): Promise<GatewayClient> {
  const client = new GatewayClient(sidecar.url);
  cleanup.push(() => client.close());
  await client.open();
  await client.connect(TEST_TOKEN);
  return client;
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function portIsFree(port: number): Promise<boolean> {
  const again = net.createServer();
  const free = await new Promise<boolean>((resolve) => {
    again.once('error', () => resolve(false));
    again.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (free) await new Promise<void>((resolve) => again.close(() => resolve()));
  return free;
}

/** A run left going in the state: started, then the sidecar closed. Its replay is what a next start waits on. */
async function leaveRunGoing(fake: FakeHermes, stateDir: string, extra: Partial<SidecarOptions> = {}): Promise<void> {
  const sidecar = await start(fake, stateDir, extra);
  cleanup.push(() => sidecar.close());
  const c = await connect(sidecar);
  fake.store.scripts.push([{ delta: 'Hello ' }, { gate: 'left-going' }, { complete: 'Hello world' }]);
  await c.request('chat.send', { sessionKey: MAIN, message: 'greet', idempotencyKey: 'left-going' });
  await c.waitFor(() => c.runKinds('left-going').includes('chat:delta'));
  await sidecar.close();
}

describe('start', () => {
  it('answers 503 to every upgrade and request until it is done, so nothing reaches a run not restored yet', async () => {
    const { fake, stateDir } = await world();
    await leaveRunGoing(fake, stateDir);
    const port = await freePort();
    const replay = fake.holdNext('GET', '/v1/runs/:runId/events');
    const starting = start(fake, stateDir, { timing: { ...FAST_TIMING, resumeReplayMs: 5_000 } }, { HERMES_SIDECAR_PORT: String(port) });
    await replay.reached;
    // Startup waits for the restored run's replay: the port is bound, but nothing is served yet
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ ok: false, status: 'starting' });
    const early = new GatewayClient(`ws://127.0.0.1:${port}`);
    cleanup.push(() => early.close());
    await expect(early.open()).rejects.toThrow(/503/);
    replay.release();
    const sidecar = await starting;
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    // The restored run holds main: a send waits behind it rather than racing it
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'next', idempotencyKey: 'after-start' })).toEqual({ runId: 'after-start', status: 'started' });
    expect(sidecar.ctx.runs.activeRuns().map((r) => r.runId)).toEqual(['left-going']);
    fake.store.openGate('left-going');
    await c.waitForRunEnd('after-start');
  });

  it('stops at the next step when stopped while it starts, and leaves nothing open', async () => {
    const { fake, stateDir } = await world();
    await leaveRunGoing(fake, stateDir);
    const port = await freePort();
    const { hermes, closes } = countedClient(fake);
    const replay = fake.holdNext('GET', '/v1/runs/:runId/events');
    const controller = new AbortController();
    const starting = start(fake, stateDir, { hermes, signal: controller.signal, timing: { ...FAST_TIMING, resumeReplayMs: 10_000 } }, { HERMES_SIDECAR_PORT: String(port) });
    await replay.reached;
    const stoppedAt = Date.now();
    controller.abort();
    await expect(starting).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - stoppedAt).toBeLessThan(4_000);
    expect(closes()).toBe(1);
    expect(await portIsFree(port)).toBe(true);
    replay.release();
  });

  it('tells a stop apart from a failure that comes after the stop was asked for', async () => {
    const { fake, stateDir } = await world();
    // Stopped at a step: the start's own stop
    const early = new AbortController();
    early.abort();
    const stopped = await start(fake, stateDir, { signal: early.signal }).catch((err: unknown) => err);
    expect(isStartAborted(stopped)).toBe(true);
    // Stopped while the state was being opened, and the open fails: that failure is what it is
    const notADir = path.join(stateDir, 'file');
    await fs.writeFile(notADir, 'x');
    const late = new AbortController();
    const starting = start(fake, path.join(notADir, 'state'), { signal: late.signal });
    late.abort();
    const failed = await starting.catch((err: unknown) => err);
    expect(failed).toMatchObject({ code: 'ENOTDIR' });
    expect(isStartAborted(failed)).toBe(false);
  });

  describe('a failure at a step closes what the steps before it opened, and throws the step\'s error', () => {
    const cases: Array<{ step: string; error: RegExp; setup: (port: number, stateDir: string) => Promise<{ extra: Partial<SidecarOptions>; env?: Record<string, string> }> }> = [
      {
        step: 'the registry (a method two groups both register)',
        error: /registered by both/,
        setup: async () => ({ extra: { groups: [...METHOD_GROUPS, defineGroup({ name: 'seam-test', handlers: { 'chat.send': () => ({}) } })] } }),
      },
      {
        step: 'the hardening limits',
        error: /no limits today/,
        setup: async () => ({ extra: { hardening: { limits: () => { throw new Error('no limits today'); } } } }),
      },
      {
        step: 'the frame log',
        error: /ENOTDIR|EEXIST/,
        setup: async (_port, stateDir) => {
          await fs.writeFile(path.join(stateDir, 'not-a-dir'), 'x');
          return { extra: {}, env: { HERMES_SIDECAR_FRAME_LOG: path.join(stateDir, 'not-a-dir', 'frames.jsonl') } };
        },
      },
      {
        step: 'the listener (the port is taken)',
        error: /EADDRINUSE/,
        setup: async (port) => {
          const taken = net.createServer();
          await new Promise<void>((resolve) => taken.listen(port, '127.0.0.1', resolve));
          cleanup.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
          return { extra: {} };
        },
      },
      {
        step: 'a group\'s attach',
        error: /cannot attach/,
        setup: async () => ({ extra: { groups: [...METHOD_GROUPS, defineGroup({ name: 'seam-test', handlers: {}, attach: () => { throw new Error('cannot attach'); } })] } }),
      },
    ];
    for (const { step, error, setup } of cases) {
      it(step, async () => {
        const { fake, stateDir } = await world();
        const port = await freePort();
        const { hermes, closes } = countedClient(fake);
        const { extra, env } = await setup(port, stateDir);
        await expect(start(fake, stateDir, { hermes, ...extra }, { HERMES_SIDECAR_PORT: String(port), ...env })).rejects.toThrow(error);
        expect(closes()).toBe(1);
        if (!step.includes('port is taken')) expect(await portIsFree(port)).toBe(true);
      });
    }

    it('the runs\' resume, when the state cannot be written: the Hermes client and the frame log close all the same', async () => {
      const { fake, stateDir } = await world();
      // A send left being posted: resume puts it back on its queue, which is a write
      const first = await start(fake, stateDir);
    cleanup.push(() => first.close());
      const c = await connect(first);
      const post = fake.holdNext('POST', '/v1/runs');
      void c.request('chat.send', { sessionKey: MAIN, message: 'held', idempotencyKey: 'left-posting' }).catch(() => null);
      await post.reached;
      await first.close();
      const onDisk = JSON.parse(await fs.readFile(path.join(stateDir, 'state.json'), 'utf8')) as { sends: Record<string, { status: string }> };
      expect(onDisk.sends['left-posting'].status).toBe('posting');
      const writes = new TestStateWriter();
      writes.failNext({ times: 20 });
      const { hermes, closes } = countedClient(fake);
      const logsBefore = frameLogs.closed;
      await expect(start(fake, stateDir, { hermes, stateWriter: writes.write }, { HERMES_SIDECAR_FRAME_LOG: path.join(stateDir, 'frames.jsonl') }))
        .rejects.toMatchObject({ code: 'EACCES' });
      expect(closes()).toBe(1);
      expect(frameLogs.closed).toBe(logsBefore + 1);
    });
  });

  it('says what is wrong when a group calls ctx.invoke from enabled, and lets it call from attach', async () => {
    const { fake, stateDir } = await world();
    const warnings: Array<{ message: string; error?: unknown }> = [];
    const log: Logger = { ...silentLogger, warn: (message, fields) => warnings.push({ message, error: fields?.error }) };
    let fromAttach: unknown = null;
    const early = defineGroup({
      name: 'seam-test-early',
      handlers: { 'agents.files.list': () => ({}) },
      enabled: async (ctx) => {
        await ctx.invoke('agents.list');
        return true;
      },
    });
    const late = defineGroup({
      name: 'seam-test-late',
      handlers: {},
      attach: (ctx) => { void ctx.invoke('agents.list').then((answer) => { fromAttach = answer; }); },
    });
    const sidecar = await start(fake, stateDir, { log, groups: [...METHOD_GROUPS, early, late] });
    cleanup.push(() => sidecar.close());
    expect(sidecar.registry.methods()).not.toContain('agents.files.list');
    const refused = warnings.find((w) => w.message.includes('could not tell whether it runs'));
    expect(String((refused?.error as Error | undefined)?.message)).toMatch(/ctx\.invoke\('agents\.list'\) was called before the method groups were registered/);
    await waitUntil(() => fromAttach !== null);
    expect(fromAttach).toMatchObject({ defaultId: 'hermes' });
  });

  it('answers health requests that miss the cache together with one probe of Hermes', async () => {
    const { fake, stateDir } = await world();
    // The startup probe is slow; requests that come while it is out share it
    fake.delayNext('GET', '/health', 300, { mode: 'after' });
    const sidecar = await start(fake, stateDir);
    cleanup.push(() => sidecar.close());
    const answers = await Promise.all([1, 2, 3].map(() => fetch(`http://127.0.0.1:${sidecar.port}/health`)));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(fake.requests.filter((r) => r.method === 'GET' && r.path === '/health')).toHaveLength(1);
  });

  it('makes a history read of a run still replaying wait for it, or answer retryable when it takes too long', async () => {
    const { fake, stateDir } = await world();
    await leaveRunGoing(fake, stateDir);
    const replay = fake.holdNext('GET', '/v1/runs/:runId/events');
    // Startup waits 100 ms for the replay, then serves; the replay is still held
    const sidecar = await start(fake, stateDir, { timing: { ...FAST_TIMING, resumeReplayMs: 100 } });
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    await expect(c.request('chat.history', { sessionKey: MAIN, limit: 20 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    replay.release();
    const read = c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as Promise<{ inFlightRun?: { text: string } }>;
    expect((await read).inFlightRun).toMatchObject({ text: 'Hello ' });
    fake.store.openGate('left-going');
  });

  it('reports a long reply still streaming whole, however short the rows are cut', async () => {
    const { fake, stateDir } = await world();
    const sidecar = await start(fake, stateDir);
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    const streamed = 'word '.repeat(2_500);
    fake.store.scripts.push([{ delta: streamed }, { gate: 'long-reply' }, { complete: streamed }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'write', idempotencyKey: 'long-reply' });
    await c.waitFor(() => c.runKinds('long-reply').includes('chat:delta'));
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { inFlightRun?: { text: string } };
    expect(read.inFlightRun?.text).toBe(streamed);
    fake.store.openGate('long-reply');
  });
});

describe('a run restored after a restart', () => {
  it('is reported by a history read only once its replay reached what was streamed, not when the replay stream broke', async () => {
    const { fake, stateDir } = await world();
    // Two deltas streamed before the restart
    const first = await start(fake, stateDir);
    cleanup.push(() => first.close());
    const c1 = await connect(first);
    fake.store.scripts.push([{ delta: 'Hel' }, { delta: 'lo ' }, { gate: 'cut-replay' }, { complete: 'Hello world' }]);
    await c1.request('chat.send', { sessionKey: MAIN, message: 'greet', idempotencyKey: 'cut-replay' });
    await c1.waitFor(() => c1.runKinds('cut-replay').filter((k) => k === 'chat:delta').length === 2);
    await first.close();
    // After the restart the replay stream breaks after its first event, and the next one is held
    const real = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 5_000 });
    cleanup.push(() => real.close());
    let opens = 0;
    let releaseSecond = () => {};
    const secondHeld = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const hermes: HermesClient = {
      ...real,
      runs: {
        ...real.runs,
        events: async (runId, options) => {
          opens += 1;
          if (opens === 2) await secondHeld;
          const stream = await real.runs.events(runId, options);
          if (opens !== 1) return stream;
          return {
            close: () => stream.close(),
            async *[Symbol.asyncIterator]() {
              for await (const event of stream) {
                yield event;
                throw new Error('stream broke');
              }
            },
          };
        },
      },
    };
    const sidecar = await start(fake, stateDir, { hermes, timing: { ...FAST_TIMING, resumeReplayMs: 150 } });
    cleanup.push(() => sidecar.close());
    await waitUntil(() => opens >= 2);
    const c = await connect(sidecar);
    await expect(c.request('chat.history', { sessionKey: MAIN, limit: 20 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    releaseSecond();
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { inFlightRun?: { text: string } };
    expect(read.inFlightRun).toMatchObject({ text: 'Hello ' });
    fake.store.openGate('cut-replay');
    await c.waitForRunEnd('cut-replay');
  });
});

describe('a run whose replay Hermes truncated after a restart', () => {
  it('is reported without the run\'s snapshot, which would lack what was streamed before', async () => {
    const { fake, stateDir } = await world();
    const first = await start(fake, stateDir);
    cleanup.push(() => first.close());
    const c1 = await connect(first);
    fake.store.scripts.push([{ delta: 'Hello ' }, { gate: 'truncate-1' }, { delta: 'wor' }, { gate: 'truncate-2' }, { complete: 'Hello world' }]);
    await c1.request('chat.send', { sessionKey: MAIN, message: 'greet', idempotencyKey: 'truncated-run' });
    await c1.waitFor(() => c1.runKinds('truncated-run').includes('chat:delta'));
    await first.close();
    // While the sidecar is down Hermes keeps only its newest event: 'Hello ' is gone from its backlog
    fake.store.backlogLimit = 1;
    fake.store.openGate('truncate-1');
    await waitUntil(() => [...fake.store.runs.values()].some((r) => r.backlog.some((item) => JSON.stringify(item.payload).includes('wor'))));
    const sidecar = await start(fake, stateDir);
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { inFlightRun?: unknown; sessionInfo: { hasActiveRun: boolean } };
    expect(read.sessionInfo.hasActiveRun).toBe(true);
    expect(read.inFlightRun).toBeUndefined();
    fake.store.openGate('truncate-2');
    await c.waitForRunEnd('truncated-run');
    const final = c.streamEvents('truncated-run').find((e) => (e.payload as { state?: string }).state === 'final');
    expect(JSON.stringify(final?.payload)).toContain('Hello world');
  });
});

describe('a run restored with no saved event checkpoint', () => {
  it('is reported without its snapshot when Hermes truncated the replay', async () => {
    const { fake, stateDir } = await world();
    const first = await start(fake, stateDir);
    cleanup.push(() => first.close());
    const c1 = await connect(first);
    fake.store.scripts.push([{ delta: 'Hello ' }, { gate: 'nockpt-1' }, { delta: 'wor' }, { gate: 'nockpt-2' }, { complete: 'Hello world' }]);
    await c1.request('chat.send', { sessionKey: MAIN, message: 'greet', idempotencyKey: 'no-checkpoint' });
    await c1.waitFor(() => c1.runKinds('no-checkpoint').includes('chat:delta'));
    // As if the process stopped before its checkpoint of the streamed events reached disk
    const { state } = first.ctx;
    state.putRun({ ...state.run('no-checkpoint')!, lastSeq: -1, frameSeq: 0 });
    await first.close();
    fake.store.backlogLimit = 1;
    fake.store.openGate('nockpt-1');
    await waitUntil(() => [...fake.store.runs.values()].some((r) => r.backlog.some((item) => JSON.stringify(item.payload).includes('wor'))));
    const sidecar = await start(fake, stateDir);
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    await sleep(100);
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as { inFlightRun?: unknown; sessionInfo: { hasActiveRun: boolean } };
    expect(read.sessionInfo.hasActiveRun).toBe(true);
    expect(read.inFlightRun).toBeUndefined();
    fake.store.openGate('nockpt-2');
    await c.waitForRunEnd('no-checkpoint');
  });

  it('releases chat.history without wedging when a resumed run falls back to pollStatus on SSE 404', async () => {
    const { fake, stateDir } = await world();
    await leaveRunGoing(fake, stateDir);
    fake.failNext('GET', '/v1/runs/:runId/events', 404);
    const sidecar = await start(fake, stateDir, { timing: { ...FAST_TIMING, resumeReplayMs: 3_000, statusPollMs: 50 } });
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    const started = Date.now();
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 20 }) as {
      inFlightRun?: unknown;
      sessionInfo: { hasActiveRun: boolean };
    };
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(read.sessionInfo.hasActiveRun).toBe(true);
    expect(read.inFlightRun).toBeUndefined();
    fake.store.openGate('left-going');
  });

  it('short-circuits runs.start when chat.abort arrives before the run is posted', async () => {
    const { fake, stateDir } = await world();
    const sidecar = await start(fake, stateDir);
    cleanup.push(() => sidecar.close());
    const c = await connect(sidecar);
    const held = fake.holdNext('POST', '/api/sessions');
    const sending = c.request('chat.send', { sessionKey: MAIN, message: 'cancel me', idempotencyKey: 'abort-pre-post' });
    await held.reached;
    const aborted = await c.request('chat.abort', { sessionKey: MAIN, runId: 'abort-pre-post' }) as {
      ok: boolean;
      aborted: boolean;
      runIds: string[];
    };
    expect(aborted).toEqual({ ok: true, aborted: true, runIds: ['abort-pre-post'] });
    held.release();
    await expect(sending).resolves.toEqual({ runId: 'abort-pre-post', status: 'started' });
    await c.waitForRunEnd('abort-pre-post');
    expect(fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs')).toEqual([]);
  });
});

describe('close', () => {
  it('cuts a socket refused at the connection limit that never answers the close handshake', async () => {
    const { fake, stateDir } = await world();
    const sidecar = await start(fake, stateDir, { hardening: { limits: () => ({ maxConnections: 1 }) } });
    await connect(sidecar);
    // A second socket upgrades, is refused, and never reads or answers the close frame
    const raw = net.connect(sidecar.port, '127.0.0.1');
    cleanup.push(() => raw.destroy());
    await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
    raw.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await new Promise<void>((resolve) => raw.once('data', () => resolve()));
    raw.pause();
    const closingAt = Date.now();
    await sidecar.close();
    expect(Date.now() - closingAt).toBeLessThan(3_000);
  });

  it('cuts an upgrade it refused while starting, when its client keeps the socket open', async () => {
    const { fake, stateDir } = await world();
    await leaveRunGoing(fake, stateDir);
    const port = await freePort();
    const replay = fake.holdNext('GET', '/v1/runs/:runId/events');
    const controller = new AbortController();
    const starting = start(fake, stateDir, { signal: controller.signal, timing: { ...FAST_TIMING, resumeReplayMs: 10_000 } }, { HERMES_SIDECAR_PORT: String(port) });
    await replay.reached;
    // An upgrade while starting gets 503, and its client keeps its own side open
    const raw = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    raw.on('error', () => {});
    cleanup.push(() => raw.destroy());
    await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
    raw.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const answer = await new Promise<string>((resolve) => raw.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8'))));
    expect(answer).toMatch(/^HTTP\/1\.1 503/);
    const stoppedAt = Date.now();
    controller.abort();
    await expect(starting).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - stoppedAt).toBeLessThan(4_000);
    expect(await portIsFree(port)).toBe(true);
    replay.release();
  });

  it('lets a request still being handled finish before the state is closed under it', async () => {
    const { fake, stateDir } = await world();
    const slow = defineGroup({
      name: 'seam-test',
      handlers: {
        'agents.files.list': async (_p, ctx) => {
          await sleep(200);
          ctx.state.extension<number>('seam-test').set('late', 1);
          return { ok: true };
        },
      },
    });
    const sidecar = await start(fake, stateDir, { groups: [...METHOD_GROUPS, slow] });
    const c = await connect(sidecar);
    void c.request('agents.files.list').catch(() => null);
    await sleep(50);
    await sidecar.close();
    const reopened = await SidecarState.open(stateDir, { log: silentLogger });
    expect(reopened.extension<number>('seam-test').get('late')).toBe(1);
    await reopened.close();
  });

  it('does not write the state after it returns for a send still being prepared, and the next start posts that send', async () => {
    const { fake, stateDir } = await world();
    const writes = new TestStateWriter();
    // Hermes' client left open by close, so a read held across close completes after it
    const { hermes } = countedClient(fake, { keepOpen: true });
    const options = { hermes, stateWriter: writes.write };
    let sidecar = await start(fake, stateDir, options);
    let c = await connect(sidecar);
    fake.store.scripts.push([{ gate: 'first' }, { complete: 'first done' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'first', idempotencyKey: 'prep-a' });
    expect(await c.request('chat.send', { sessionKey: MAIN, message: 'second', idempotencyKey: 'prep-b' })).toEqual({ runId: 'prep-b', status: 'started' });
    await sidecar.close();
    // While it is down the first run ends; the next start settles it and takes B off the queue, whose floor read is held
    fake.store.openGate('first');
    const floor = fake.holdNext('GET', '/api/sessions/:id/messages', { match: (query) => query.get('limit') === '1' });
    sidecar = await start(fake, stateDir, options);
    await floor.reached;
    await sidecar.close();
    const written = writes.written.length;
    floor.release();
    await sleep(200);
    expect(writes.written.length).toBe(written);
    const onDisk = JSON.parse(await fs.readFile(path.join(stateDir, 'state.json'), 'utf8')) as { sends: Record<string, { status: string }> };
    expect(onDisk.sends['prep-b'].status).toBe('queued');
    sidecar = await start(fake, stateDir, options);
    cleanup.push(() => sidecar.close());
    c = await connect(sidecar);
    await waitUntil(() => fake.requests.some((r) => r.method === 'POST' && r.path === '/v1/runs' && (r.body as { input?: string }).input === 'second'));
    await waitUntil(() => sidecar.ctx.state.send('prep-b')?.status === 'completed');
  });

  it('closes the Hermes client and the frame log even when the last state write fails, and throws that failure', async () => {
    const { fake, stateDir } = await world();
    const writes = new TestStateWriter();
    const { hermes, closes } = countedClient(fake);
    const sidecar = await start(fake, stateDir, { hermes, stateWriter: writes.write }, { HERMES_SIDECAR_FRAME_LOG: path.join(stateDir, 'frames.jsonl') });
    const logsBefore = frameLogs.closed;
    sidecar.ctx.state.extension<number>('seam-test').set('unsaved', 1);
    writes.failNext({ times: 20 });
    await expect(sidecar.close()).rejects.toMatchObject({ code: 'EACCES' });
    expect(closes()).toBe(1);
    expect(frameLogs.closed).toBe(logsBefore + 1);
  });

  it('waits for the startup checks still running before it closes the Hermes client', async () => {
    const { fake, stateDir } = await world();
    const order: string[] = [];
    const { hermes } = countedClient(fake, { onClose: () => order.push('Hermes client closed') });
    const sidecar = await start(fake, stateDir, {
      hermes,
      probes: {
        startup: async (ctx) => {
          await sleep(150);
          await ctx.hermes.capabilities.health();
          order.push('startup checks done');
        },
      },
    });
    await sidecar.close();
    expect(order).toEqual(['startup checks done', 'Hermes client closed']);
  });

  it('closes once when it is closed twice', async () => {
    const { fake, stateDir } = await world();
    const { hermes, closes } = countedClient(fake);
    const sidecar = await start(fake, stateDir, { hermes });
    const first = sidecar.close();
    const second = sidecar.close();
    expect(second).toBe(first);
    await first;
    await sidecar.close();
    expect(closes()).toBe(1);
  });
});
