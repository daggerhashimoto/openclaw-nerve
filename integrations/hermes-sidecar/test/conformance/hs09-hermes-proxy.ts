/**
 * HS-09: a Hermes that misbehaves. An HTTP proxy in front of the fake Hermes that passes every
 * request through, except those a rule takes: an answer that is garbage, cut short, huge, late
 * forever, a redirect, an unexpected status, or an event stream that repeats, garbles or drops its
 * frames. The sidecar is pointed at the proxy (`HERMES_URL`), so it meets these answers exactly as
 * it would meet them from a Hermes in trouble or a proxy between them.
 *
 * Everything it opens is closed by `close()`; held answers are cut then.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export type ProxyAction =
  /** Answer with this status, body and content type instead of Hermes. */
  | { kind: 'answer'; status: number; body: string; contentType?: string; headers?: Record<string, string> }
  /** Never answer (until the proxy closes). */
  | { kind: 'hang' }
  /** Send the head and part of a body of `length` bytes, then cut the connection. */
  | { kind: 'cut'; length: number; sent: number; status?: number }
  /** Answer 200 with this many bytes of JSON-looking text. */
  | { kind: 'huge'; bytes: number }
  /** Pass the event stream through, rewriting each SSE frame (`data: …` block) with `frame`. */
  | { kind: 'sse'; frame: (block: string, index: number) => string }
  /** Pass the event stream through for `bytes` bytes, then cut the connection mid-frame. */
  | { kind: 'sse-cut'; bytes: number };

export interface ProxyRule {
  method?: string;
  path: RegExp;
  /** How many requests it takes; it stays forever without. */
  times?: number;
  action: ProxyAction;
}

export class HermesProxy {
  target = '';
  readonly rules: ProxyRule[] = [];
  /** Requests that reached the proxy (`METHOD /path?query`). */
  readonly seen: string[] = [];
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private readonly upstream = new Set<http.ClientRequest>();
  private port = 0;

  constructor() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Take the next `times` requests matching `path` (and `method`) with `action`. */
  when(path: RegExp, action: ProxyAction, options: { method?: string; times?: number } = {}): void {
    this.rules.push({ path, action, method: options.method, times: options.times });
  }

  clear(): void {
    this.rules.splice(0);
  }

  async close(): Promise<void> {
    for (const req of this.upstream) req.destroy();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private take(method: string, path: string): ProxyAction | null {
    const at = this.rules.findIndex((rule) => (!rule.method || rule.method === method) && rule.path.test(path) && (rule.times === undefined || rule.times > 0));
    if (at < 0) return null;
    const rule = this.rules[at];
    if (rule.times !== undefined) rule.times -= 1;
    return rule.action;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    this.seen.push(`${method} ${url}`);
    const path = url.split('?')[0];
    const action = this.take(method, path);
    // Read the body first either way: a request body left unread would hold the socket
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (!action || action.kind === 'sse' || action.kind === 'sse-cut') {
        this.forward(req, body, res, action);
        return;
      }
      switch (action.kind) {
        case 'answer':
          res.writeHead(action.status, { 'Content-Type': action.contentType ?? 'application/json; charset=utf-8', ...action.headers });
          res.end(action.body);
          return;
        case 'hang':
          return;
        case 'cut':
          res.writeHead(action.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(action.length) });
          res.write('x'.repeat(Math.min(action.sent, action.length - 1)));
          setTimeout(() => res.socket?.destroy(), 5);
          return;
        case 'huge': {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          const piece = `"${'h'.repeat(64 * 1024 - 3)}",`;
          let left = action.bytes;
          res.write('[');
          const pump = () => {
            while (left > 0) {
              left -= piece.length;
              if (!res.write(piece)) {
                res.once('drain', pump);
                return;
              }
            }
            res.end('0]');
          };
          res.on('error', () => {});
          pump();
          return;
        }
      }
    });
  }

  private forward(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse, action: Extract<ProxyAction, { kind: 'sse' | 'sse-cut' }> | null): void {
    const headers = { ...req.headers, host: new URL(this.target).host };
    const upstream = http.request(`${this.target}${req.url ?? '/'}`, { method: req.method, headers });
    this.upstream.add(upstream);
    upstream.on('close', () => this.upstream.delete(upstream));
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.destroy();
    });
    res.on('close', () => upstream.destroy());
    upstream.on('response', (up) => {
      const sse = String(up.headers['content-type'] ?? '').startsWith('text/event-stream');
      const out = { ...up.headers };
      if (sse && action) delete out['content-length'];
      res.writeHead(up.statusCode ?? 502, out);
      if (!sse || !action) {
        up.pipe(res);
        return;
      }
      if (action.kind === 'sse-cut') {
        let sent = 0;
        up.on('data', (chunk: Buffer) => {
          const room = action.bytes - sent;
          if (room <= 0) return;
          res.write(chunk.subarray(0, room));
          sent += Math.min(room, chunk.length);
          if (sent >= action.bytes) setTimeout(() => res.socket?.destroy(), 5);
        });
        up.on('end', () => res.end());
        return;
      }
      // Rewrite frame by frame: a frame ends at a blank line
      let buffer = '';
      let index = 0;
      up.setEncoding('utf8');
      up.on('data', (text: string) => {
        buffer += text;
        let cut = buffer.indexOf('\n\n');
        while (cut >= 0) {
          const block = buffer.slice(0, cut + 2);
          buffer = buffer.slice(cut + 2);
          res.write(block.startsWith('data:') || block.startsWith('id:') ? action.frame(block, index++) : block);
          cut = buffer.indexOf('\n\n');
        }
      });
      up.on('end', () => res.end(buffer));
    });
    upstream.end(body.length > 0 ? body : undefined);
  }
}

export async function startProxy(target: string): Promise<HermesProxy> {
  const proxy = new HermesProxy();
  proxy.target = target;
  await proxy.listen();
  return proxy;
}

/** mulberry32: the same seed gives the same sequence, so a failure can be replayed. */
export class Rng {
  private state: number;
  readonly seed: number;
  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.state = this.seed;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

/** The seeds a test runs: `SIDECAR_FUZZ_SEED` replays one, `SIDECAR_FUZZ_SEEDS` runs that many from 1 (a soak). */
export function seeds(defaults: readonly number[]): number[] {
  if (process.env.SIDECAR_FUZZ_SEED) return [Number(process.env.SIDECAR_FUZZ_SEED)];
  if (process.env.SIDECAR_FUZZ_SEEDS) return Array.from({ length: Number(process.env.SIDECAR_FUZZ_SEEDS) }, (_, i) => i + 1);
  return [...defaults];
}
