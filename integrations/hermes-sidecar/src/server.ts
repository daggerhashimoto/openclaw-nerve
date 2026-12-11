/**
 * One HTTP server: the gateway WebSocket (any path), `GET /health` (Nerve probes it,
 * server/routes/health.ts) and `POST /tools/invoke` (tools/invoke.ts). It binds where the config
 * says (loopback by default; config.ts refuses anything else unless told to).
 *
 * `close()` stops accepting, tells clients the sidecar is going (`shutdown`), closes their
 * sockets, stops reading run streams (unsettled runs stay in the registry for the next start),
 * and flushes the state.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { SidecarConfig } from './config.js';
import { RunManager, type RunTiming } from './core/runManager.js';
import { SessionDirectory } from './core/sessionDirectory.js';
import { createHermesClient, type HermesClient } from './hermes/client.js';
import { HermesError } from './hermes/http.js';
import { createLogger, type Logger } from './log.js';
import { implementedMethods, methodScope } from './manifest.js';
import { SessionKeys } from './mapping/sessionKeys.js';
import type { Group, SidecarContext } from './methods/context.js';
import { METHOD_GROUPS } from './methods/index.js';
import { GatewayEndpoint, PROTOCOL_EVENTS } from './protocol/endpoint.js';
import { openFrameLog, type FrameLog } from './protocol/frameLog.js';
import { ErrorCodes, type ErrorShape } from './protocol/frames.js';
import type { ConnectionPolicy } from './protocol/handshake.js';
import { ConnectionHub } from './protocol/hub.js';
import { MethodRegistry } from './protocol/registry.js';
import { SidecarState, type StateLimits, type StateWriter } from './state/store.js';
import { handleToolsInvoke, toolSettings } from './tools/invoke.js';
import { ConfigError, parseConfig } from './config.js';
import { hardening as defaultHardening, type Hardening, type Refusal } from './protocol/hardening.js';
import { unknownMethodError } from './protocol/frames.js';
import type { CallInfo, MethodGroup } from './protocol/registry.js';
import { probes as defaultProbes, type Probes } from './probes.js';
import { parseSettings, type Env, type SettingsSpec, type SettingsStore } from './settings.js';

export const SIDECAR_VERSION = '0.1.0';

export const DEFAULT_POLICY: ConnectionPolicy = {
  maxPayload: 8 * 1024 * 1024,
  maxBufferedBytes: 16 * 1024 * 1024,
  tickIntervalMs: 30_000,
};

export interface SidecarOptions {
  config: SidecarConfig;
  log?: Logger;
  /** A Hermes client to use instead of one built from the config (tests). */
  hermes?: HermesClient;
  timing?: Partial<RunTiming>;
  stateLimits?: Partial<StateLimits>;
  /** Writes the state file instead of the atomic file writer (tests: a write that fails or waits). */
  stateWriter?: StateWriter;
  policy?: Partial<ConnectionPolicy>;
  challengeTimeoutMs?: number;
  /**
   * The settings of the groups, the tools, the hardening and the probes, already parsed
   * (`loadConfiguration`). Without it they are parsed from `env`.
   */
  settings?: SettingsStore;
  /** Where settings are read when `settings` is not given (tests pass an object); default the process environment. */
  env?: Env;
  /** Method groups to run instead of METHOD_GROUPS (tests of a seam). The manifest check is skipped then. */
  groups?: readonly Group[];
  /** Hooks to use instead of protocol/hardening.ts (tests). */
  hardening?: Partial<Hardening & HttpAuthFailureHook & ConnectAuthFailureHook>;
  /** Hooks to use instead of probes.ts (tests). */
  probes?: Partial<Probes>;
  /** How long startup waits for a group's `enabled` answer before taking it as disabled. */
  enableTimeoutMs?: number;
  /**
   * Stops the sidecar: during start, at the next step (startSidecar then rejects with an
   * AbortError, having closed what it opened); after start, as close() does. For signals that
   * arrive while it starts.
   */
  signal?: AbortSignal;
}

/** Every settings spec the sidecar parses: each group's, the tools', the hardening's, the probes'. */
export function settingsSpecs(
  groups: readonly Group[] = METHOD_GROUPS,
  hardening: Pick<Hardening, 'settings'> = defaultHardening,
  probes: Pick<Probes, 'settings'> = defaultProbes,
): SettingsSpec<unknown>[] {
  return [...groups.map((group) => group.settings).filter((spec): spec is SettingsSpec<unknown> => Boolean(spec)), toolSettings, hardening.settings, probes.settings];
}

/**
 * The core configuration and every owner's settings, from one environment. All problems are
 * reported together, in one ConfigError, each naming its variable and never its value.
 */
export function loadConfiguration(env: Env, options: { homedir?: string } = {}): { config: SidecarConfig; settings: SettingsStore } {
  const problems: string[] = [];
  let config: SidecarConfig | null = null;
  try {
    config = parseConfig(env, options);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    problems.push(...err.problems);
  }
  const parsed = parseSettings(settingsSpecs(), env);
  problems.push(...parsed.problems);
  if (problems.length > 0 || !config) throw new ConfigError(problems);
  return { config, settings: parsed.store };
}

/** A refusal's `retryAfterMs` as a Retry-After header value: whole seconds, 1 when it names no wait. */
function retryAfterSeconds(ms: unknown): string {
  return String(typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 1_000) : 1);
}

/**
 * Answer an HTTP request the hardening refused. 413 and 429 carry the error types an OpenClaw
 * gateway sends for them (`invalid_request_error`, `rate_limited`), and 429 a `Retry-After` in
 * seconds from the refusal's `retryAfterMs` (1 when it has none); other refusals carry their code.
 */
function httpRefusal(res: http.ServerResponse, refusal: Refusal & { retryAfterMs?: number }): void {
  const status = refusal.httpStatus ?? 403;
  const type = status === 413 ? 'invalid_request_error' : status === 429 ? 'rate_limited' : refusal.code;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (status === 429) headers['Retry-After'] = retryAfterSeconds(refusal.retryAfterMs);
  res.writeHead(status, headers);
  res.end(JSON.stringify({ ok: false, error: { type, message: refusal.message } }));
}

export interface RunningSidecar {
  host: string;
  port: number;
  /** ws://host:port, what Nerve's GATEWAY_URL points at. */
  url: string;
  ctx: SidecarContext;
  registry: MethodRegistry<SidecarContext>;
  close(): Promise<void>;
}

/**
 * Text going to a client with the Hermes key and the sidecar token taken out, whole: unlike the
 * logger's redaction, it is never shortened (a reply or a question can be long).
 */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('[redacted]');
  }
  return out;
}

/**
 * A hook the hardening may add (src/protocol/hardening.ts): told of every `POST /tools/invoke`
 * refused with 401, with the request (peer address, headers), as the other HTTP hooks are.
 */
export interface HttpAuthFailureHook {
  noteHttpAuthFailure?(req: http.IncomingMessage, ctx: SidecarContext): void;
}

/**
 * A hook the hardening may add (src/protocol/hardening.ts): told of every `connect` refused for a
 * wrong or missing token, once per refusal, with the peer's address and origin. The endpoint checks
 * the token before `admitConnect`, so this is how such a refusal reaches the hardening.
 */
export interface ConnectAuthFailureHook {
  noteConnectAuthFailure?(info: { remoteAddress: string | null; origin: string | null }, ctx: SidecarContext): void;
}

/** A method error for a Hermes failure: the message is already short and scrubbed. */
export function hermesErrorShape(err: unknown): ErrorShape | null {
  if (!(err instanceof HermesError)) return null;
  if (err.kind === 'http' && err.status === 404) return { code: ErrorCodes.NOT_FOUND, message: err.message };
  if (err.kind === 'http' && err.status !== null && err.status >= 400 && err.status < 500 && err.status !== 429) {
    return { code: ErrorCodes.INVALID_REQUEST, message: err.message };
  }
  return { code: ErrorCodes.UNAVAILABLE, message: err.message, retryable: err.retryable };
}

/** How long close waits for each kind of work still going (connections, requests, runs, checks). */
const CLOSE_WAIT_MS = 2_000;

/** How long a socket whose upgrade was refused is given to read the answer before it is cut. */
const REFUSED_UPGRADE_MS = 1_000;

/** Resolves when `work` settles or after `ms`, whichever is first; never rejects. */
async function within(work: Promise<unknown> | null, ms: number): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.then(() => {}, () => {}),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
  ]);
  if (timer) clearTimeout(timer);
}

const STOPPED_WHILE_STARTING = Symbol('stopped while starting');

function abortError(): Error {
  const err = new Error('the sidecar was stopped while it started');
  err.name = 'AbortError';
  Object.defineProperty(err, STOPPED_WHILE_STARTING, { value: true });
  return err;
}

/**
 * Whether startSidecar rejected because `options.signal` stopped it: a clean stop. Any other
 * error, also one that comes after the stop was asked for (a state directory that cannot be
 * opened, say), is a failure.
 */
export function isStartAborted(err: unknown): boolean {
  return err instanceof Error && (err as Error & { [STOPPED_WHILE_STARTING]?: boolean })[STOPPED_WHILE_STARTING] === true;
}

/**
 * Start the sidecar. Start and close follow one order, and each step relies only on the steps
 * before it.
 *
 * Start:
 *  1. The settings are parsed; a problem throws ConfigError before anything is opened.
 *  2. The state is opened. From here on a failure closes what was opened (the close below) and
 *     the original error is thrown.
 *  3. The Hermes client, the hub, the session directory and the run manager are made. Nothing
 *     connects or runs yet.
 *  4. Each group decides whether it runs (`enabled`, bounded by `enableTimeoutMs`). `ctx.invoke`
 *     is not available yet (the groups are not registered): a call throws an error that says so.
 *  5. The registry is built from the groups that run and checked against the manifest. From here
 *     `ctx.invoke` works.
 *     The groups' session exclusions (`excludeSession`) apply from here.
 *  6. The hardening limits are read and the frame log is opened.
 *  7. The listener binds the port, so a port in use fails startup early. Until step 11 every
 *     WebSocket upgrade and HTTP request is answered 503 `starting`: no request reaches a group
 *     that is not attached or a session whose run is not restored yet.
 *  8. The groups attach, in order (run listeners, history hooks, key rules, timers). An attach
 *     must not start a run; one that throws fails startup.
 *  9. The tick timer starts; the Hermes probe and the startup checks run in the background.
 * 10. The runs resume: restored runs are claimed before anything else can run, queued sends go
 *     back on their queues, and startup waits a bounded time for the replays. A history read of a
 *     run still replaying after that waits for it (`runs.restored`).
 * 11. Requests are served.
 * An abort of `options.signal` during start stops it at the next step, closes what was opened and
 * throws an AbortError; after start it closes the sidecar.
 *
 * Close (it also undoes a failed start; a second call returns the same promise):
 *  1. Nothing new is taken: upgrades and requests get 503 `stopping`; the listener stops accepting.
 *  2. Every client gets `shutdown` and its socket is closed (bounded). Any socket still open then,
 *     one refused at the connection limit or refused its upgrade included, is cut.
 *  3. Requests still being handled finish (bounded).
 *  4. The runs stop: nothing new is posted, event streams close, pumps and sends still being
 *     prepared finish (bounded). A send not posted yet stays on disk and is posted at the next start.
 *     Removals of unused Hermes sessions still to be tried again stop.
 *  5. The background startup checks finish (bounded).
 *  6. The groups detach, the last attached first.
 *  7. The HTTP connections and the listener close.
 *  8. The state is written a last time; nothing writes it after this.
 *  9. The Hermes client and the frame log close.
 * Every step runs even when one before it failed; close then throws the first error.
 */
export async function startSidecar(options: SidecarOptions): Promise<RunningSidecar> {
  const { config, signal } = options;
  // 1. Settings
  const secrets = [config.hermesApiKey, config.token];
  const log = options.log ?? createLogger({ level: config.logLevel, secrets });
  const scrub = (text: string) => scrubSecrets(text, secrets);
  const startedAt = Date.now();
  const groups = options.groups ?? METHOD_GROUPS;
  const hardening: Hardening & HttpAuthFailureHook & ConnectAuthFailureHook = { ...defaultHardening, ...options.hardening };
  const probes: Probes = { ...defaultProbes, ...options.probes };
  let settings = options.settings;
  if (!settings) {
    const parsed = parseSettings(settingsSpecs(groups, hardening, probes), options.env ?? process.env);
    if (parsed.problems.length > 0) throw new ConfigError(parsed.problems);
    settings = parsed.store;
  }
  const settingsStore: SettingsStore = settings;
  if (signal?.aborted) throw abortError();

  // 2. State
  const state = await SidecarState.open(config.stateDir, { log, limits: options.stateLimits, writer: options.stateWriter });

  // 3. The parts, inert until used
  const hermes = options.hermes ?? createHermesClient({
    baseUrl: config.hermesUrl,
    apiKey: config.hermesApiKey,
    timeoutMs: config.hermesTimeoutMs,
  });
  const hub = new ConnectionHub();
  const keys = new SessionKeys(config.agentId);
  const directory = new SessionDirectory({ hermes, state, keys, log });
  const runs = new RunManager({ hermes, state, hub, directory, agentId: config.agentId, log, scrub, timing: options.timing });

  let phase: 'starting' | 'serving' | 'stopping' = 'starting';
  const detach: Array<() => void | Promise<void>> = [];
  let endpoint: GatewayEndpoint<SidecarContext> | null = null;
  let wss: WebSocketServer | null = null;
  let server: http.Server | null = null;
  let frameLog: FrameLog | null = null;
  let startupChecks: Promise<void> | null = null;
  let closing: Promise<void> | null = null;
  /**
   * Sockets whose upgrade was refused: answered and ended, but a client that keeps its side open
   * would hold them (and the listener's close) for good. Each is cut after REFUSED_UPGRADE_MS, and
   * every one left is cut at close.
   */
  const refused = new Set<Duplex>();
  const refuseUpgrade = (socket: Duplex, answer: string) => {
    refused.add(socket);
    const timer = setTimeout(() => socket.destroy(), REFUSED_UPGRADE_MS);
    timer.unref();
    socket.once('close', () => {
      clearTimeout(timer);
      refused.delete(socket);
    });
    socket.on('error', () => {});
    socket.end(answer);
  };
  const shutdown = (): Promise<void> => {
    closing ??= (async () => {
      phase = 'stopping';
      const errors: unknown[] = [];
      const step = async (what: string, fn: () => unknown): Promise<void> => {
        try {
          await fn();
        } catch (err) {
          log.error(`close: ${what} failed`, { error: err });
          errors.push(err);
        }
      };
      // 1. Stop taking anything new
      const listening = server?.listening ? server : null;
      const stopped = listening ? new Promise<void>((resolve) => listening.close(() => resolve())) : Promise.resolve();
      // 2, 3. Connections, then the requests still being handled
      await step('connections', async () => {
        await endpoint?.close('sidecar stopping', CLOSE_WAIT_MS);
        for (const ws of wss?.clients ?? []) ws.terminate();
        for (const socket of refused) socket.destroy();
        wss?.close();
      });
      // 4. Runs
      await step('runs', () => runs.close(CLOSE_WAIT_MS));
      directory.close();
      // 5. Startup checks
      await step('startup checks', () => within(startupChecks, CLOSE_WAIT_MS));
      // 6. Groups, last attached first
      for (const dispose of [...detach].reverse()) await step('group detach', dispose);
      // 7. HTTP
      server?.closeAllConnections();
      await step('listener', () => stopped);
      // 8. State
      await step('state', () => state.close());
      // 9. Hermes and the frame log
      await step('Hermes client', () => hermes.close());
      await step('frame log', () => frameLog?.close());
      if (errors.length > 0) throw errors[0];
    })();
    return closing;
  };

  const aborted = new Promise<void>((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const stopIfAborted = () => {
    if (signal?.aborted) throw abortError();
  };

  try {
    const running = await startServing();
    phase = 'serving';
    signal?.addEventListener('abort', () => {
      shutdown().catch((err: unknown) => log.error('close after abort failed', { error: err }));
    }, { once: true });
    return running;
  } catch (err) {
    await shutdown().catch((closeErr: unknown) => log.error('could not close after a failed start', { error: closeErr }));
    throw err;
  }

  async function startServing(): Promise<RunningSidecar> {
    let hermesVersion: string | null = null;
    let health: { at: number; ok: boolean } | null = null;
    let probing: Promise<boolean> | null = null;
    /** Hermes' health, cached briefly; requests that miss the cache together share one probe. */
    const probeHermes = (): Promise<boolean> => {
      if (health && Date.now() - health.at < 2_000) return Promise.resolve(health.ok);
      probing ??= (async () => {
        try {
          const result = await hermes.capabilities.health();
          if (result.version) hermesVersion = result.version;
          health = { at: Date.now(), ok: result.ok };
        } catch {
          health = { at: Date.now(), ok: false };
        }
        return health.ok;
      })().finally(() => { probing = null; });
      return probing;
    };

    let registry: MethodRegistry<SidecarContext> | null = null;
    /** ctx.invoke: a registered method called from inside the sidecar, with every scope. */
    const invoke = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (!registry) {
        throw new Error(`ctx.invoke('${method.slice(0, 80)}') was called before the method groups were registered; it works from attach on, not in enabled`);
      }
      const found = registry.lookup(method);
      if (!found) throw unknownMethodError(method);
      const after: Array<() => void> = [];
      const call: CallInfo = { connId: 'internal', scopes: new Set(['operator.admin']), afterResponse: (fn) => { after.push(fn); } };
      const result = await found.handler(params, ctx, call);
      for (const fn of after) fn();
      return result;
    };

    const ctx: SidecarContext = {
      agentId: config.agentId,
      keys,
      hermes,
      state,
      hub,
      directory,
      runs,
      log,
      scrub,
      startedAt,
      hermesVersion: () => hermesVersion,
      settings: settingsStore,
      invoke: (method, params = {}) => invoke(method, params),
      hooks: { history: new Set() },
    };

    // 4. Which groups run: each decides once (a probe gets a few seconds at most)
    const enabled: MethodGroup<SidecarContext>[] = [];
    const disabledMethods = new Set<string>();
    for (const group of groups) {
      let on = true;
      if (group.enabled) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          on = await Promise.race([
            Promise.resolve(group.enabled(ctx)),
            new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), options.enableTimeoutMs ?? 5_000); }),
            aborted.then(() => false),
          ]);
        } catch (err) {
          log.warn('a method group could not tell whether it runs; it is off', { group: group.name, error: err });
          on = false;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      stopIfAborted();
      if (on) enabled.push(group);
      else {
        for (const name of Object.keys(group.handlers)) disabledMethods.add(name);
        log.info('method group is off', { group: group.name });
      }
    }

    // 5. Registry
    const built = new MethodRegistry<SidecarContext>(enabled, methodScope, PROTOCOL_EVENTS);
    if (!options.groups) {
      const advertised = built.methods();
      // A group that is off advertises nothing, though the manifest says its methods are implemented
      const declared = implementedMethods().filter((name) => !disabledMethods.has(name));
      if (advertised.join(',') !== declared.join(',')) {
        throw new Error(`method groups and manifest disagree: advertised [${advertised.join(', ')}], manifest implements [${declared.join(', ')}]`);
      }
    }
    registry = built;
    // The sessions the groups that run keep to themselves never reach the session list
    for (const group of enabled) {
      if (group.excludeSession) directory.excludeSessions((id) => group.excludeSession!(id));
    }

    // 6. Limits and the frame log
    const limits = hardening.limits(ctx);
    frameLog = config.frameLog ? openFrameLog(config.frameLog, secrets) : null;
    const policy: ConnectionPolicy = { ...DEFAULT_POLICY, ...limits.policy, ...options.policy };
    const gateway = new GatewayEndpoint<SidecarContext>({
      registry: built,
      ctx,
      hub,
      token: config.token,
      policy,
      log,
      serverVersion: () => `nerve-hermes-sidecar/${SIDECAR_VERSION} (hermes-agent ${hermesVersion ?? 'unknown'})`,
      startedAt,
      frameLog,
      mapError: hermesErrorShape,
      challengeTimeoutMs: options.challengeTimeoutMs,
      maxConnections: limits.maxConnections,
      maxInFlight: limits.maxInFlight,
      admitConnect: (conn, request) => hardening.admitConnect(conn, request, ctx),
      admitRequest: (conn, frame) => hardening.admitRequest(conn, frame, ctx),
      onConnectAuthFailure: (conn) => hardening.noteConnectAuthFailure?.({ remoteAddress: conn.remoteAddress, origin: conn.origin }, ctx),
    });
    endpoint = gateway;

    // 7. The listener: everything waits for `serving`
    const notServing = () => (phase === 'starting' ? 'starting' : 'stopping');
    const httpServer = http.createServer((req, res) => {
      if (phase !== 'serving') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '1' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: false, status: notServing() }));
        return;
      }
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/health' || path === '/tools/invoke') {
        const refusal = hardening.admitHttp(req, ctx);
        if (refusal) {
          httpRefusal(res, refusal);
          return;
        }
      }
      if (path === '/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD' });
          res.end();
          return;
        }
        void probeHermes().then((ok) => {
          let checks: Record<string, unknown> = {};
          try {
            checks = probes.health(ctx);
          } catch (err) {
            log.error('health checks failed', { error: err });
          }
          const extra = Object.keys(checks).length > 0 ? { checks } : {};
          const body = JSON.stringify(ok
            ? { ok: true, status: 'live', hermes: 'ok', ...(hermesVersion ? { hermesVersion } : {}), ...extra }
            : { ok: false, status: 'hermes-unreachable', hermes: 'unreachable', ...extra });
          res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : body);
        });
        return;
      }
      if (path === '/tools/invoke') {
        // The tools facade checks the token itself: a 401 from it is told to the hardening
        res.once('finish', () => {
          if (res.statusCode !== 401 || !hardening.noteHttpAuthFailure) return;
          try {
            hardening.noteHttpAuthFailure(req, ctx);
          } catch (err) {
            log.error('noteHttpAuthFailure failed', { error: err });
          }
        });
        handleToolsInvoke(req, res, ctx, config.token).catch((err) => {
          log.error('tools/invoke failed', { error: err });
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        return;
      }
      res.writeHead(path === '/' ? 426 : 404, { 'Content-Type': 'text/plain' });
      res.end(path === '/' ? 'Upgrade Required' : 'Not Found');
    });
    httpServer.headersTimeout = 10_000;
    httpServer.requestTimeout = 30_000;
    server = httpServer;

    const sockets = new WebSocketServer({ noServer: true, maxPayload: policy.maxPayload, perMessageDeflate: false });
    wss = sockets;
    httpServer.on('upgrade', (req, socket, head) => {
      if (phase !== 'serving') {
        refuseUpgrade(socket, `HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${notServing()}`);
        return;
      }
      const refusal: (Refusal & { retryAfterMs?: number }) | null = hardening.admitSocket(req, ctx);
      if (refusal) {
        const status = refusal.httpStatus ?? 403;
        // A 429 says when to try again, as the HTTP path does (`httpRefusal`)
        const wait = status === 429 ? `Retry-After: ${retryAfterSeconds(refusal.retryAfterMs)}\r\n` : '';
        refuseUpgrade(socket, `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Forbidden'}\r\n${wait}Content-Type: text/plain\r\nConnection: close\r\n\r\n${refusal.message.replace(/[\r\n]/g, ' ')}`);
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => gateway.handle(ws, req));
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
    stopIfAborted();
    const address = httpServer.address() as AddressInfo;
    const host = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;

    // 8. Groups attach; one that throws fails startup, and the groups attached before it detach
    for (const group of enabled) {
      const dispose = group.attach?.(ctx);
      if (dispose) detach.push(dispose);
    }

    // 9. Tick timer, background probe and startup checks
    gateway.start();
    startupChecks = probeHermes().then((ok) => {
      if (ok) log.info('Hermes reachable', { version: hermesVersion });
      else log.warn('Hermes is not reachable yet; requests will fail until it is');
    }).then(() => probes.startup(ctx)).catch((err) => log.error('startup checks failed', { error: err }));

    // 10. Runs
    await Promise.race([runs.resume(), aborted]);
    stopIfAborted();

    return {
      host: config.host,
      port: address.port,
      url: `ws://${host}:${address.port}`,
      ctx,
      registry: built,
      close: shutdown,
    };
  }
}
