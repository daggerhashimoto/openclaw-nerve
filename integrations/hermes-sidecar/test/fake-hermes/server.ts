/**
 * An in-process fake of the Hermes Agent v1.0.0 API server, for tests: no network beyond
 * loopback, no real Hermes.
 *
 * The HTTP layer here is generic: bearer auth with Hermes' 401 envelope, a route table, JSON
 * helpers, a request log, and switches to take the server down. Each API area registers its own
 * routes from its own file (sessions.ts, runs.ts, capabilities.ts, and the seams for jobs, models,
 * skills and the rest), against the shared model in store.ts. A method group adds routes in its
 * own area file and never edits this one.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { FakeStore } from './store.js';

export type RouteParams = Record<string, string>;

export interface FakeRequest {
  method: string;
  path: string;
  params: RouteParams;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  raw: http.IncomingMessage;
}

export type RouteHandler = (req: FakeRequest, res: http.ServerResponse) => void | Promise<void>;

interface Route {
  method: string;
  pattern: string;
  parts: string[];
  handler: RouteHandler;
  auth: boolean;
}

/** A one-shot failure on a route: the next `remaining` requests get `status` with Hermes' error envelope. */
interface FailRule {
  method: string;
  pattern: string;
  status: number;
  code: string;
  remaining: number;
}

/**
 * A one-shot delay on a route: `before` holds the request back before the handler sees it (the
 * answer reflects the store as it is after the wait); `after` builds the answer now and holds its
 * body back (the answer reflects the store as it was).
 */
interface DelayRule {
  method: string;
  pattern: string;
  ms: number;
  mode: 'before' | 'after';
  remaining: number;
  /** Held until released instead of for `ms` (`holdNext`). */
  hold?: { reached: () => void; released: Promise<void> };
  /** Only requests whose query this accepts. */
  match?: (query: URLSearchParams) => boolean;
}

/** A request `holdNext` holds: `reached` once it is held, `release()` lets it go on. */
export interface HeldRequest {
  reached: Promise<void>;
  release(): void;
}

export interface LoggedRequest {
  method: string;
  /** The path as it arrived, still percent-encoded. */
  rawPath: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  authorized: boolean;
}

export const FAKE_API_KEY = 'fake-hermes-key-0123456789abcdef';

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** Hermes' error envelope (gateway/platforms/api_server.py:737 `_openai_error`). */
export function sendError(res: http.ServerResponse, status: number, message: string, code: string | null = null): void {
  sendJson(res, status, { error: { message, type: 'invalid_request_error', param: null, code } });
}

export interface FakeHermesOptions {
  apiKey?: string;
  version?: string;
}

export class FakeHermes {
  readonly store = new FakeStore();
  readonly requests: LoggedRequest[] = [];
  readonly apiKey: string;
  readonly version: string;
  /** Answer every request with this status (a Hermes in trouble); null for normal service. */
  failWith: number | null = null;
  private readonly routes: Route[] = [];
  private readonly delays: DelayRule[] = [];
  private readonly failures: FailRule[] = [];
  private readonly areas = new Map<string, unknown>();
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private port = 0;
  private readonly closers: Array<() => void> = [];

  constructor(options: FakeHermesOptions = {}) {
    this.apiKey = options.apiKey ?? FAKE_API_KEY;
    this.version = options.version ?? '1.0.0';
    this.server = http.createServer((req, res) => {
      void this.dispatch(req, res).catch((err) => {
        if (!res.headersSent) sendError(res, 500, `fake hermes: ${(err as Error).message}`);
        else res.destroy();
      });
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Register a route. `:name` segments match one path segment, percent-decoded. */
  route(method: string, pattern: string, handler: RouteHandler, options: { auth?: boolean } = {}): void {
    this.routes.push({ method, pattern, parts: pattern.split('/').filter(Boolean), handler, auth: options.auth ?? true });
  }

  /** Delay the next `times` requests to a route (its pattern as registered, e.g. `/api/sessions/:id/messages`). */
  delayNext(method: string, pattern: string, ms: number, options: { mode?: 'before' | 'after'; times?: number } = {}): void {
    this.delays.push({ method, pattern, ms, mode: options.mode ?? 'before', remaining: options.times ?? 1 });
  }

  /**
   * Hold the next request to a route until `release()`: `before` before the handler runs, `after`
   * with its answer built and waiting; `match` picks requests by their query. For races that a timed
   * delay would only make likely.
   */
  holdNext(method: string, pattern: string, options: { mode?: 'before' | 'after'; match?: (query: URLSearchParams) => boolean } = {}): HeldRequest {
    let reached!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.delays.push({ method, pattern, ms: 0, mode: options.mode ?? 'before', remaining: 1, hold: { reached, released }, match: options.match });
    return { reached: held, release };
  }

  /**
   * Fail the next `times` requests to a route with `status` (a page that cannot be read, a Hermes
   * that is busy): conformance's scripted controls, and any group's error paths.
   */
  failNext(method: string, pattern: string, status: number, options: { code?: string; times?: number } = {}): void {
    this.failures.push({ method, pattern, status, code: options.code ?? 'fake_failure', remaining: options.times ?? 1 });
  }

  /**
   * State of one fake area (jobs, approvals, usage, ...), made by `init` on first use. An area
   * file keeps its own model here instead of editing store.ts.
   */
  area<T>(name: string, init: () => T): T {
    if (!this.areas.has(name)) this.areas.set(name, init());
    return this.areas.get(name) as T;
  }

  private takeFailure(route: Route): FailRule | null {
    const rule = this.failures.find((f) => f.method === route.method && f.pattern === route.pattern && f.remaining > 0);
    if (!rule) return null;
    rule.remaining -= 1;
    return rule;
  }

  private takeDelay(route: Route, query: URLSearchParams): DelayRule | null {
    const rule = this.delays.find((d) => d.method === route.method && d.pattern === route.pattern && d.remaining > 0 && (!d.match || d.match(query)));
    if (!rule) return null;
    rule.remaining -= 1;
    return rule;
  }

  /** Run `fn` at close (an area's timers). */
  onClose(fn: () => void): void {
    this.closers.push(fn);
  }

  async listen(port = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Stop listening and cut every open connection: Hermes went away. */
  async down(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }

  /** Listen again on the same port. */
  async up(): Promise<void> {
    await this.listen(this.port);
  }

  /** Cut every open connection without stopping the server (dropped streams). */
  dropConnections(): void {
    for (const socket of this.sockets) socket.destroy();
  }

  async close(): Promise<void> {
    for (const fn of this.closers.splice(0)) fn();
    this.store.close();
    if (this.server.listening) await this.down();
  }

  private match(method: string, parts: string[]): { route: Route; params: RouteParams } | null {
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: RouteParams = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const want = route.parts[i];
        if (want.startsWith(':')) params[want.slice(1)] = parts[i];
        else if (want !== parts[i]) ok = false;
      }
      if (ok) return { route, params };
    }
    return null;
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake-hermes');
    const rawParts = url.pathname.split('/').filter(Boolean);
    let parts: string[];
    try {
      parts = rawParts.map((part) => decodeURIComponent(part));
    } catch {
      sendError(res, 400, 'bad path');
      return;
    }
    const text = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    const authorized = req.headers.authorization === `Bearer ${this.apiKey}`;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (key !== 'authorization' && typeof value === 'string') headers[key] = value;
    }
    this.requests.push({
      method: req.method ?? 'GET',
      rawPath: url.pathname,
      path: `/${parts.join('/')}`,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
      authorized,
    });
    if (this.failWith !== null) {
      sendError(res, this.failWith, 'fake hermes is failing on purpose');
      return;
    }
    const found = this.match(req.method ?? 'GET', parts);
    if (!found) {
      sendError(res, 404, 'Not Found');
      return;
    }
    if (found.route.auth && !authorized) {
      // gateway/platforms/api_server.py:1405 `_auth_failed_response`
      sendJson(res, 401, { error: { message: 'Invalid gateway API key (API_SERVER_KEY)', type: 'gateway_auth_error', code: 'gateway_auth_failed' } });
      return;
    }
    const failure = this.takeFailure(found.route);
    if (failure) {
      sendError(res, failure.status, 'fake hermes is failing this route on purpose', failure.code);
      return;
    }
    const delay = this.takeDelay(found.route, url.searchParams);
    const wait = (rule: DelayRule) => {
      rule.hold?.reached();
      return rule.hold ? rule.hold.released : new Promise<void>((resolve) => setTimeout(resolve, rule.ms));
    };
    if (delay?.mode === 'before') await wait(delay);
    if (delay?.mode === 'after') {
      const end = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
      res.end = ((...args: unknown[]) => {
        void wait(delay).then(() => end(...args));
        return res;
      }) as typeof res.end;
    }
    await found.route.handler({
      method: req.method ?? 'GET',
      path: url.pathname,
      params: found.params,
      query: url.searchParams,
      headers: req.headers,
      body,
      raw: req,
    }, res);
  }
}
