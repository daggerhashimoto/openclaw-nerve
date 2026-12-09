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
import type { SidecarContext } from './methods/context.js';
import { METHOD_GROUPS } from './methods/index.js';
import { GatewayEndpoint, PROTOCOL_EVENTS } from './protocol/endpoint.js';
import { openFrameLog, type FrameLog } from './protocol/frameLog.js';
import { ErrorCodes, type ErrorShape } from './protocol/frames.js';
import type { ConnectionPolicy } from './protocol/handshake.js';
import { ConnectionHub } from './protocol/hub.js';
import { MethodRegistry } from './protocol/registry.js';
import { SidecarState, type StateLimits } from './state/store.js';
import { handleToolsInvoke } from './tools/invoke.js';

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
  policy?: Partial<ConnectionPolicy>;
  challengeTimeoutMs?: number;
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

  const state = await SidecarState.open(config.stateDir, { log, limits: options.stateLimits });
  const hermes = options.hermes ?? createHermesClient({
    baseUrl: config.hermesUrl,
    apiKey: config.hermesApiKey,
    timeoutMs: config.hermesTimeoutMs,
  });
  const hub = new ConnectionHub();
  const keys = new SessionKeys(config.agentId);
  const directory = new SessionDirectory({ hermes, state, keys, log });
  const runs = new RunManager({ hermes, state, hub, directory, agentId: config.agentId, log, scrub, timing: options.timing });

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
  };

  const registry = new MethodRegistry<SidecarContext>(METHOD_GROUPS, methodScope, PROTOCOL_EVENTS);
  const advertised = registry.methods();
  const declared = implementedMethods();
  if (advertised.join(',') !== declared.join(',')) {
    throw new Error(`method groups and manifest disagree: advertised [${advertised.join(', ')}], manifest implements [${declared.join(', ')}]`);
  }

  const frameLog: FrameLog | null = config.frameLog ? openFrameLog(config.frameLog, secrets) : null;
  const policy: ConnectionPolicy = { ...DEFAULT_POLICY, ...options.policy };
  const endpoint = new GatewayEndpoint<SidecarContext>({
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
  });

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      void probeHermes().then((ok) => {
        const body = JSON.stringify(ok
          ? { ok: true, status: 'live', hermes: 'ok', ...(hermesVersion ? { hermesVersion } : {}) }
          : { ok: false, status: 'hermes-unreachable', hermes: 'unreachable' });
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
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: policy.maxPayload, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => endpoint.handle(ws, req));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const host = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;

  const detach: Array<() => void | Promise<void>> = [];
  for (const group of METHOD_GROUPS) {
    const dispose = group.attach?.(ctx);
    if (dispose) detach.push(dispose);
  }
  endpoint.start();
  void probeHermes().then((ok) => {
    if (ok) log.info('Hermes reachable', { version: hermesVersion });
    else log.warn('Hermes is not reachable yet; requests will fail until it is');
  });
  await runs.resume();

  let closing: Promise<void> | null = null;
  return {
    host: config.host,
    port: address.port,
    url: `ws://${host}:${address.port}`,
    ctx,
    registry,
    close() {
      closing ??= (async () => {
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
        await endpoint.close();
        wss.close();
        await runs.close();
        for (const dispose of detach) {
          try {
            await dispose();
          } catch (err) {
            log.error('group detach failed', { error: err });
          }
        }
        server.closeAllConnections();
        await stopped;
        await state.close();
        hermes.close();
        await frameLog?.close();
      })();
      return closing;
    },
  };
}
