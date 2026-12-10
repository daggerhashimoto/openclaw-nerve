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
import { WebSocketServer } from 'ws';
import type { SidecarConfig } from './config.js';
import { RunManager, type RunTiming } from './core/runManager.js';
import { SessionDirectory } from './core/sessionDirectory.js';
import { createHermesClient, type HermesClient } from './hermes/client.js';
import { HermesError } from './hermes/http.js';
import { createLogger, redact, type Logger } from './log.js';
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
  hardening?: Partial<Hardening>;
  /** Hooks to use instead of probes.ts (tests). */
  probes?: Partial<Probes>;
  /** How long startup waits for a group's `enabled` answer before taking it as disabled. */
  enableTimeoutMs?: number;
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

function httpRefusal(res: http.ServerResponse, refusal: Refusal): void {
  const body = JSON.stringify({ ok: false, error: { type: refusal.code, message: refusal.message } });
  res.writeHead(refusal.httpStatus ?? 403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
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

/** A method error for a Hermes failure: the message is already short and scrubbed. */
export function hermesErrorShape(err: unknown): ErrorShape | null {
  if (!(err instanceof HermesError)) return null;
  if (err.kind === 'http' && err.status === 404) return { code: ErrorCodes.NOT_FOUND, message: err.message };
  if (err.kind === 'http' && err.status !== null && err.status >= 400 && err.status < 500 && err.status !== 429) {
    return { code: ErrorCodes.INVALID_REQUEST, message: err.message };
  }
  return { code: ErrorCodes.UNAVAILABLE, message: err.message, retryable: err.retryable };
}

export async function startSidecar(options: SidecarOptions): Promise<RunningSidecar> {
  const { config } = options;
  const secrets = [config.hermesApiKey, config.token];
  const log = options.log ?? createLogger({ level: config.logLevel, secrets });
  const scrub = (text: string) => redact(text, secrets) as string;
  const startedAt = Date.now();
  const groups = options.groups ?? METHOD_GROUPS;
  const hardening: Hardening = { ...defaultHardening, ...options.hardening };
  const probes: Probes = { ...defaultProbes, ...options.probes };
  let settings = options.settings;
  if (!settings) {
    const parsed = parseSettings(settingsSpecs(groups, hardening, probes), options.env ?? process.env);
    if (parsed.problems.length > 0) throw new ConfigError(parsed.problems);
    settings = parsed.store;
  }
  const settingsStore: SettingsStore = settings;

  const state = await SidecarState.open(config.stateDir, { log, limits: options.stateLimits, writer: options.stateWriter });
  const hermes = options.hermes ?? createHermesClient({
    baseUrl: config.hermesUrl,
    apiKey: config.hermesApiKey,
    timeoutMs: config.hermesTimeoutMs,
  });
  const hub = new ConnectionHub();
  const keys = new SessionKeys(config.agentId);
  const directory = new SessionDirectory({ hermes, state, keys, log });
  const runs = new RunManager({ hermes, state, hub, directory, agentId: config.agentId, log, scrub, timing: options.timing });

  // What startup opens, closed by close() or, when startup fails part way, before the error is thrown
  const detach: Array<() => void | Promise<void>> = [];
  let endpoint: GatewayEndpoint<SidecarContext> | null = null;
  let wss: WebSocketServer | null = null;
  let server: http.Server | null = null;
  let frameLog: FrameLog | null = null;
  let closing: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    closing ??= (async () => {
      const listening = server?.listening ? server : null;
      const stopped = listening ? new Promise<void>((resolve) => listening.close(() => resolve())) : Promise.resolve();
      await endpoint?.close();
      wss?.close();
      await runs.close();
      for (const dispose of detach) {
        try {
          await dispose();
        } catch (err) {
          log.error('group detach failed', { error: err });
        }
      }
      server?.closeAllConnections();
      await stopped;
      await state.close();
      hermes.close();
      await frameLog?.close();
    })();
    return closing;
  };

  try {
    return await startServing();
  } catch (err) {
    await shutdown().catch((closeErr: unknown) => log.error('could not close after a failed start', { error: closeErr }));
    throw err;
  }

  async function startServing(): Promise<RunningSidecar> {
    let hermesVersion: string | null = null;
    let health: { at: number; ok: boolean } | null = null;
    const probeHermes = async (): Promise<boolean> => {
      if (health && Date.now() - health.at < 2_000) return health.ok;
      try {
        const result = await hermes.capabilities.health();
        if (result.version) hermesVersion = result.version;
        health = { at: Date.now(), ok: result.ok };
      } catch {
        health = { at: Date.now(), ok: false };
      }
      return health.ok;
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

    // Which groups run: each decides once, at startup (a probe gets a few seconds at most)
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
          ]);
        } catch (err) {
          log.warn('a method group could not tell whether it runs; it is off', { group: group.name, error: err });
          on = false;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (on) enabled.push(group);
      else {
        for (const name of Object.keys(group.handlers)) disabledMethods.add(name);
        log.info('method group is off', { group: group.name });
      }
    }

    const registry = new MethodRegistry<SidecarContext>(enabled, methodScope, PROTOCOL_EVENTS);
    if (!options.groups) {
      const advertised = registry.methods();
      // A group that is off advertises nothing, though the manifest says its methods are implemented
      const declared = implementedMethods().filter((name) => !disabledMethods.has(name));
      if (advertised.join(',') !== declared.join(',')) {
        throw new Error(`method groups and manifest disagree: advertised [${advertised.join(', ')}], manifest implements [${declared.join(', ')}]`);
      }
    }

    /** ctx.invoke: a registered method called from inside the sidecar, with every scope. */
    const invoke = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const found = registry.lookup(method);
      if (!found) throw unknownMethodError(method);
      const after: Array<() => void> = [];
      const call: CallInfo = { connId: 'internal', scopes: new Set(['operator.admin']), afterResponse: (fn) => { after.push(fn); } };
      const result = await found.handler(params, ctx, call);
      for (const fn of after) fn();
      return result;
    };

    const limits = hardening.limits(ctx);
    frameLog = config.frameLog ? openFrameLog(config.frameLog, secrets) : null;
    const policy: ConnectionPolicy = { ...DEFAULT_POLICY, ...limits.policy, ...options.policy };
    const gateway = new GatewayEndpoint<SidecarContext>({
      registry,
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
    });
    endpoint = gateway;

    const httpServer = http.createServer((req, res) => {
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
      const refusal = hardening.admitSocket(req, ctx);
      if (refusal) {
        const status = refusal.httpStatus ?? 403;
        socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Forbidden'}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${refusal.message.replace(/[\r\n]/g, ' ')}`);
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
    const address = httpServer.address() as AddressInfo;
    const host = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;

    // A group that throws here fails startup; the groups attached before it are detached again
    for (const group of enabled) {
      const dispose = group.attach?.(ctx);
      if (dispose) detach.push(dispose);
    }
    gateway.start();
    void probeHermes().then((ok) => {
      if (ok) log.info('Hermes reachable', { version: hermesVersion });
      else log.warn('Hermes is not reachable yet; requests will fail until it is');
    }).then(() => probes.startup(ctx)).catch((err) => log.error('startup checks failed', { error: err }));
    await runs.resume();

    return {
      host: config.host,
      port: address.port,
      url: `ws://${host}:${address.port}`,
      ctx,
      registry,
      close: shutdown,
    };
  }
}
