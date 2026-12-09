/**
 * An in-process fake of the Hermes Agent v1.0.0 API server, for tests: no network beyond
 * loopback, no real Hermes.
 *
 * The HTTP layer here is generic: bearer auth with Hermes' 401 envelope, a route table, JSON
 * helpers, a request log, and switches to take the server down. Each API area registers its own
 * routes from its own file (sessions.ts, runs.ts, capabilities.ts, and the jobs/models/skills seams
 * wave 1 fills), against the shared model in store.ts. A wave 1 card adds routes in its own area
 * file and never edits this one.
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
  parts: string[];
  handler: RouteHandler;
  auth: boolean;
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
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, auth: options.auth ?? true });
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
