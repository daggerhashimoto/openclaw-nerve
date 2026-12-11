/**
 * The HTTP transport to the Hermes API server: bearer auth, deadlines, response size caps, typed
 * errors, and streamed responses for SSE.
 *
 * It uses node:http(s) rather than the global fetch so that it never depends on what a host
 * environment puts on globalThis (a jsdom test realm replaces AbortSignal, which undici's fetch
 * then refuses), and so a stream can be torn down by destroying its socket.
 *
 * Paths are passed as segments and every segment is percent-encoded here, so a session id or run
 * id that came from a client can never change the shape of a Hermes URL. "." and ".." are refused.
 *
 * The API key is only ever put in the Authorization header. Error messages are cut short and have
 * the key scrubbed, in case an upstream echoes a header back.
 */
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

export type HermesErrorKind = 'http' | 'network' | 'timeout' | 'protocol' | 'too_large';

export class HermesError extends Error {
  readonly kind: HermesErrorKind;
  /** HTTP status, for kind "http". */
  readonly status: number | null;
  /** Hermes' error code (`error.code` in its envelope), when it sent one. */
  readonly code: string | null;
  constructor(kind: HermesErrorKind, message: string, options: { status?: number | null; code?: string | null } = {}) {
    super(message);
    this.name = 'HermesError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
  }

  /** Worth trying again later: Hermes was unreachable, slow, overloaded or failing. */
  get retryable(): boolean {
    if (this.kind === 'network' || this.kind === 'timeout') return true;
    return this.kind === 'http' && this.status !== null && (this.status === 429 || this.status >= 500);
  }
}

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  method: HttpMethod;
  /** Path segments under the base URL, unencoded; each is percent-encoded. */
  path: readonly string[];
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface JsonResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

/** A streamed response body as text chunks; `close()` tears the connection down. */
export interface TextStream extends AsyncIterable<string> {
  readonly status: number;
  close(): void;
}

export interface HermesTransport {
  request(options: RequestOptions): Promise<JsonResponse>;
  /** Open a streamed GET. Resolves once the response head is in; a non-2xx answer rejects. */
  stream(options: RequestOptions & { idleTimeoutMs: number }): Promise<TextStream>;
  close(): void;
}

export interface TransportOptions {
  baseUrl: URL;
  apiKey: string;
  timeoutMs: number;
  maxResponseBytes?: number;
}

const USER_AGENT = 'nerve-hermes-sidecar/0.1';
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** The URL for a path under the base: segments encoded, the base's own path prefix kept. */
export function buildUrl(base: URL, segments: readonly string[], query?: RequestOptions['query']): URL {
  for (const segment of segments) {
    if (typeof segment !== 'string' || segment.length === 0 || segment === '.' || segment === '..') {
      throw new HermesError('protocol', 'invalid Hermes path segment');
    }
  }
  const url = new URL(base.toString());
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = `${prefix}/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  url.search = '';
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

/** The key replaced in the whole text first, then the text cut short: a cut never leaves part of the key. */
export function scrubMessage(text: string, secret: string): string {
  const clean = secret ? text.split(secret).join('[redacted]') : text;
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
}

/**
 * The deadline of one request. Until the response head arrives it fails the request; after that,
 * whoever reads the body takes it over (`expireWith`) or ends it (`clear`), so a body that stalls
 * is bounded too.
 */
interface Deadline {
  clear(): void;
  expireWith(fn: (err: HermesError) => void): void;
}

/**
 * The message and code of a Hermes error envelope: `{error: {message, code}}` (sessions, runs), or
 * `{error: "<text>"}` (jobs, as Hermes v1.0.0 answers them).
 */
function envelope(body: unknown): { message: string | null; code: string | null } {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (typeof error === 'string') return { message: error, code: null };
  if (!error || typeof error !== 'object') return { message: null, code: null };
  const { message, code } = error as { message?: unknown; code?: unknown };
  return {
    message: typeof message === 'string' ? message : null,
    code: typeof code === 'string' ? code : null,
  };
}

export function createHttpTransport(options: TransportOptions): HermesTransport {
  const isHttps = options.baseUrl.protocol === 'https:';
  // Two pools: a run's event stream holds its socket for the whole run, so streams get their own,
  // and an answer to a question or an approval never waits behind 32 runs that are streaming
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 32 })
    : new http.Agent({ keepAlive: true, maxSockets: 32 });
  const streamAgent = isHttps
    ? new https.Agent({ keepAlive: false, maxSockets: 512 })
    : new http.Agent({ keepAlive: false, maxSockets: 512 });
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  function open(req: RequestOptions, onResponse: (res: http.IncomingMessage, request: http.ClientRequest, deadline: Deadline) => void, onError: (err: HermesError) => void, deadlineMs: number | null, lane: 'request' | 'stream' = 'request'): http.ClientRequest {
    const url = buildUrl(options.baseUrl, req.path, req.query);
    const body = req.body === undefined ? null : Buffer.from(JSON.stringify(req.body), 'utf8');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...req.headers,
      Authorization: `Bearer ${options.apiKey}`,
    };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
    }
    const request = (isHttps ? https : http).request(url, { method: req.method, headers, agent: lane === 'stream' ? streamAgent : agent });
    let settled = false;
    const fail = (err: HermesError) => {
      if (settled) return;
      settled = true;
      onError(err);
    };
    let expire: (err: HermesError) => void = fail;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (deadlineMs !== null) {
      timer = setTimeout(() => {
        timer = null;
        const err = new HermesError('timeout', `Hermes did not answer ${req.method} /${req.path[0] ?? ''} within ${deadlineMs} ms`);
        expire(err);
        request.destroy(err);
      }, deadlineMs);
    }
    const deadline: Deadline = {
      clear() {
        if (timer) clearTimeout(timer);
        timer = null;
      },
      expireWith(fn) {
        expire = fn;
      },
    };
    request.on('response', (res) => {
      settled = true;
      onResponse(res, request, deadline);
    });
    request.on('error', (err) => {
      deadline.clear();
      fail(err instanceof HermesError ? err : new HermesError('network', `Hermes is not reachable: ${scrubMessage((err as NodeJS.ErrnoException).code ?? err.message, options.apiKey)}`));
    });
    request.end(body ?? undefined);
    return request;
  }

  /** Read a whole JSON body within the request's deadline. */
  function readJson(res: http.IncomingMessage, request: http.ClientRequest, what: string, deadline: Deadline): Promise<JsonResponse> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        deadline.clear();
        fn();
      };
      deadline.expireWith((err) => finish(() => reject(err)));
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          finish(() => reject(new HermesError('too_large', `Hermes answer to ${what} is larger than ${maxBytes} bytes`)));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (err) => finish(() => reject(err instanceof HermesError ? err : new HermesError('network', `Hermes connection failed during ${what}`))));
      res.on('aborted', () => finish(() => reject(new HermesError('network', `Hermes closed the connection during ${what}`))));
      res.on('end', () => finish(() => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = null;
        if (text.length > 0) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const { message, code } = envelope(body);
          reject(new HermesError('http', scrubMessage(`Hermes ${what} failed (${status}): ${message ?? (typeof body === 'string' ? body : 'no detail')}`, options.apiKey), { status, code }));
          return;
        }
        resolve({ status, headers: res.headers, body });
      }));
    });
  }

  return {
    request(req) {
      const what = `${req.method} /${req.path.join('/')}`.slice(0, 120);
      return new Promise<JsonResponse>((resolve, reject) => {
        open(req, (res, request, deadline) => {
          readJson(res, request, what, deadline).then(resolve, reject);
        }, reject, req.timeoutMs ?? options.timeoutMs);
      });
    },

    stream(req) {
      const what = `${req.method} /${req.path.join('/')}`.slice(0, 120);
      return new Promise<TextStream>((resolve, reject) => {
        open({ ...req, headers: { Accept: 'text/event-stream', ...req.headers } }, (res, request, deadline) => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            // The error body is read within the request's deadline: a body that stalls cannot hold the run's pump
            readJson(res, request, what, deadline).then(
              () => reject(new HermesError('protocol', `Hermes ${what} did not stream`)),
              reject,
            );
            return;
          }
          deadline.clear();
          // No byte for idleTimeoutMs means the stream is dead: Hermes sends a keepalive every 10 s
          // (gateway/platforms/api_server.py:190 CHAT_COMPLETIONS_SSE_KEEPALIVE_SECONDS).
          res.setTimeout(req.idleTimeoutMs, () => {
            res.destroy(new HermesError('timeout', `Hermes ${what} went quiet for ${req.idleTimeoutMs} ms`));
          });
          const decoder = new StringDecoder('utf8');
          resolve({
            status,
            close() {
              res.destroy();
              request.destroy();
            },
            async *[Symbol.asyncIterator]() {
              try {
                for await (const chunk of res) {
                  const text = decoder.write(chunk as Buffer);
                  if (text) yield text;
                }
                const rest = decoder.end();
                if (rest) yield rest;
              } catch (err) {
                if (err instanceof HermesError) throw err;
                throw new HermesError('network', `Hermes ${what} stream broke`);
              } finally {
                res.destroy();
              }
            },
          });
        }, reject, req.timeoutMs ?? options.timeoutMs, 'stream');
      });
    },

    close() {
      agent.destroy();
      streamAgent.destroy();
    },
  };
}
