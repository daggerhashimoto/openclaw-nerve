/**
 * Test harness: a fake Hermes and a sidecar on ephemeral loopback ports, a minimal protocol v4
 * client, and temp directories.
 *
 * Temp directories come from `os.tmpdir()`, which follows TMPDIR: on a box where /tmp is RAM, run
 * the tests with TMPDIR pointing at a disk directory. Everything is removed by `close()`.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { parseConfig, type SidecarConfig } from '../../src/config.js';
import type { RunTiming } from '../../src/core/runManager.js';
import { silentLogger, type Logger } from '../../src/log.js';
import { startSidecar, type RunningSidecar, type SidecarOptions } from '../../src/server.js';
import { writeFileAtomic } from '../../src/state/atomic.js';
import type { StateWriter } from '../../src/state/store.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';

export const TEST_TOKEN = 'test-sidecar-token-0123456789abcdef';

/** Timings short enough for tests. */
export const FAST_TIMING: Partial<RunTiming> = {
  reconnectDelaysMs: [20, 40, 80],
  statusPollMs: 30,
  statusGiveUpMs: 400,
  postRunReadTimeoutMs: 2_000,
  settleCheckMs: 80,
  idleTimeoutMs: 3_000,
};

export async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `hermes-sidecar-${prefix}-`));
}

export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

export function testConfig(fake: FakeHermes, stateDir: string, env: Record<string, string> = {}): SidecarConfig {
  return parseConfig({
    HERMES_URL: fake.url,
    HERMES_API_KEY: FAKE_API_KEY,
    HERMES_SIDECAR_TOKEN: TEST_TOKEN,
    HERMES_SIDECAR_PORT: '0',
    HERMES_SIDECAR_STATE_DIR: stateDir,
    ...env,
  });
}

/**
 * A state writer a test can fail or hold (`startHarness({ sidecar: { stateWriter: writes.write } })`),
 * so a write failure does not depend on the file system or the user the tests run as.
 */
export class TestStateWriter {
  private readonly rules: Array<{ match: (data: string) => boolean; fail: boolean; reached: () => void; released: Promise<void> | null }> = [];
  /** Every write that went through, in order. */
  readonly written: string[] = [];

  readonly write: StateWriter = async (file, data) => {
    const at = this.rules.findIndex((rule) => rule.match(data));
    if (at >= 0) {
      const [rule] = this.rules.splice(at, 1);
      rule.reached();
      if (rule.released) await rule.released;
      if (rule.fail) throw Object.assign(new Error('EACCES: permission denied (test)'), { code: 'EACCES' });
    }
    await writeFileAtomic(file, data);
    this.written.push(data);
  };

  /** Fail the next `times` writes whose content `match` accepts (every write by default). */
  failNext(options: { times?: number; match?: (data: string) => boolean } = {}): void {
    for (let i = 0; i < (options.times ?? 1); i++) {
      this.rules.push({ match: options.match ?? (() => true), fail: true, reached: () => {}, released: null });
    }
  }

  /** Hold the next write whose content `match` accepts until `release()`; then fail it or write it. */
  holdNext(match: (data: string) => boolean, options: { fail?: boolean } = {}): { reached: Promise<void>; release(): void } {
    let reached!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.rules.push({ match, fail: options.fail ?? false, reached, released });
    return { reached: held, release };
  }

  /** Drop the rules not used yet. */
  clear(): void {
    this.rules.splice(0);
  }
}

export interface Harness {
  fake: FakeHermes;
  sidecar: RunningSidecar;
  stateDir: string;
  clients: GatewayClient[];
  /** Connect a client and complete the handshake. */
  client(options?: { token?: string | null; scopes?: string[] }): Promise<GatewayClient>;
  /** Stop the sidecar and start a new one on the same state and fake (a restart). */
  restart(): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  timing?: Partial<RunTiming>;
  log?: Logger;
  env?: Record<string, string>;
  sidecar?: Partial<SidecarOptions>;
  /** Called with the fake before the sidecar starts (seed sessions, scripts); a promise it returns is awaited. */
  seed?: (fake: FakeHermes) => unknown;
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  let stateDir: string | null = null;
  const start = () => startSidecar({
    config: testConfig(fake, stateDir!, options.env),
    log: options.log ?? silentLogger,
    timing: { ...FAST_TIMING, ...options.timing },
    // Group settings come from the same object as the core's, never from the process environment
    env: { ...options.env },
    ...options.sidecar,
  });
  let sidecar: RunningSidecar;
  try {
    await options.seed?.(fake);
    stateDir = await makeTempDir('state');
    sidecar = await start();
  } catch (err) {
    // No harness to close: release what was made, and report why setup failed
    await fake.close().catch(() => {});
    if (stateDir) await removeDir(stateDir).catch(() => {});
    throw err;
  }
  const dir = stateDir;
  const clients: GatewayClient[] = [];
  const harness: Harness = {
    fake,
    get sidecar() {
      return sidecar;
    },
    stateDir: dir,
    clients,
    async client(clientOptions = {}) {
      const client = new GatewayClient(sidecar.url);
      clients.push(client);
      await client.open();
      await client.connect(clientOptions.token === undefined ? TEST_TOKEN : clientOptions.token, clientOptions.scopes);
      return client;
    },
    async restart() {
      for (const client of clients.splice(0)) client.close();
      await sidecar.close();
      sidecar = await start();
    },
    async close() {
      for (const client of clients.splice(0)) client.close();
      // Every step is tried; the first failure is reported after all of them
      const results = await Promise.allSettled([sidecar.close()]);
      results.push(...await Promise.allSettled([fake.close()]));
      results.push(...await Promise.allSettled([removeDir(dir)]));
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
  return harness;
}

export interface Frame {
  type: string;
  id?: string;
  ok?: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
  event?: string;
  seq?: number;
}

export class RpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A bare protocol v4 client: what Nerve's browser hook does, without React. */
export class GatewayClient {
  readonly url: string;
  readonly frames: Frame[] = [];
  readonly events: Frame[] = [];
  ws: WebSocket | null = null;
  hello: Record<string, unknown> | null = null;
  closeCode: number | null = null;
  closeReason = '';
  private challenge: Frame | null = null;
  private nextId = 0;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private readonly waiters = new Set<() => void>();

  constructor(url: string) {
    this.url = url;
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as Frame;
        this.frames.push(frame);
        if (frame.type === 'event') {
          if (frame.event === 'connect.challenge') this.challenge = frame;
          else this.events.push(frame);
        }
        if (frame.type === 'res' && frame.id) {
          const pending = this.pending.get(frame.id);
          if (pending) {
            this.pending.delete(frame.id);
            if (frame.ok) pending.resolve(frame.payload);
            else pending.reject(new RpcError(frame.error?.code ?? 'UNKNOWN', frame.error?.message ?? 'failed'));
          }
        }
        for (const wake of [...this.waiters]) wake();
      });
      ws.on('close', (code, reason) => {
        this.closeCode = code;
        this.closeReason = String(reason);
        for (const pending of this.pending.values()) pending.reject(new RpcError('CLOSED', 'socket closed'));
        this.pending.clear();
        for (const wake of [...this.waiters]) wake();
      });
      ws.on('error', () => {});
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
  }

  send(frame: unknown): void {
    this.ws!.send(JSON.stringify(frame));
  }

  /** Wait for the challenge, send connect, resolve with hello-ok. */
  async connect(token: string | null, scopes = ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing']): Promise<Record<string, unknown>> {
    await this.waitFor(() => this.challenge !== null, 2_000, 'connect.challenge');
    this.hello = await this.request('connect', {
      minProtocol: 4,
      maxProtocol: 4,
      client: { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'test' },
      role: 'operator',
      scopes,
      ...(token === null ? {} : { auth: { token } }),
      caps: ['tool-events'],
    }) as Record<string, unknown>;
    return this.hello;
  }

  get nonce(): string | null {
    return (this.challenge?.payload as { nonce?: string } | undefined)?.nonce ?? null;
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = `r${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ type: 'req', id, method, params });
    });
  }

  /** Resolve once `test()` holds; reject after `timeoutMs`. */
  waitFor(test: () => boolean, timeoutMs = 5_000, what = 'condition'): Promise<void> {
    if (test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!test()) return;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${what}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      this.waiters.add(check);
    });
  }

  /** Events of one run, in arrival order. */
  runEvents(runId: string): Frame[] {
    return this.events.filter((frame) => (frame.payload as { runId?: string } | undefined)?.runId === runId);
  }

  /** `agent:<stream>:<phase>` / `chat:<state>` labels of a run's events. */
  runKinds(runId: string): string[] {
    return this.runEvents(runId).map((frame) => {
      const p = frame.payload as { stream?: string; state?: string; data?: { phase?: string } };
      if (frame.event === 'agent') return `agent:${p.stream}:${p.data?.phase}`;
      return frame.event === 'chat' ? `chat:${p.state}` : String(frame.event);
    });
  }

  /** `runKinds` without the `sessions.changed` nudge that follows a run's end. */
  streamKinds(runId: string): string[] {
    return this.runKinds(runId).filter((kind) => kind !== 'sessions.changed');
  }

  /** The run's `chat` and `agent` frames (no nudge). */
  streamEvents(runId: string): Frame[] {
    return this.runEvents(runId).filter((frame) => frame.event === 'chat' || frame.event === 'agent');
  }

  waitForRunEnd(runId: string, timeoutMs = 5_000): Promise<void> {
    return this.waitFor(() => this.runKinds(runId).some((kind) => kind === 'chat:final' || kind === 'chat:aborted' || kind === 'chat:error'), timeoutMs, `end of run ${runId}`);
  }

  waitForClose(timeoutMs = 2_000): Promise<void> {
    return this.waitFor(() => this.closeCode !== null, timeoutMs, 'close');
  }

  close(): void {
    try {
      this.ws?.terminate();
    } catch {
      // already gone
    }
  }
}

/**
 * Wait until `test` holds, checking every few milliseconds: for state outside a client (the fake's
 * runs and requests), which `GatewayClient.waitFor` does not see change.
 */
export async function waitUntil(test: () => boolean, timeoutMs = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
