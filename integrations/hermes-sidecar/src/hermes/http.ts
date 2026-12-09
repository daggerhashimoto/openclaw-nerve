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

function scrub(text: string, secret: string): string {
  const short = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return secret ? short.split(secret).join('[redacted]') : short;
}

/** The message and code of a Hermes error envelope (`{error: {message, code}}`), if it is one. */
function envelope(body: unknown): { message: string | null; code: string | null } {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object') return { message: null, code: null };
  const { message, code } = error as { message?: unknown; code?: unknown };
  return {
    message: typeof message === 'string' ? message : null,
    code: typeof code === 'string' ? code : null,
  };
}

export function createHttpTransport(options: TransportOptions): HermesTransport {
  const isHttps = options.baseUrl.protocol === 'https:';
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 32 })
    : new http.Agent({ keepAlive: true, maxSockets: 32 });
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  function open(req: RequestOptions, onResponse: (res: http.IncomingMessage, request: http.ClientRequest) => void, onError: (err: HermesError) => void, deadlineMs: number | null): http.ClientRequest {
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
    const request = (isHttps ? https : http).request(url, { method: req.method, headers, agent });
    let settled = false;
    const fail = (err: HermesError) => {
      if (settled) return;
      settled = true;
      onError(err);
    };
    let deadline: ReturnType<typeof setTimeout> | null = null;
    if (deadlineMs !== null) {
      deadline = setTimeout(() => {
        const err = new HermesError('timeout', `Hermes did not answer ${req.method} /${req.path[0] ?? ''} within ${deadlineMs} ms`);
        fail(err);
        request.destroy(err);
      }, deadlineMs);
    }
    request.on('response', (res) => {
      settled = true;
      if (deadline) {
        // The deadline covers the whole body for a plain request; the caller clears it.
        (res as http.IncomingMessage & { deadline?: ReturnType<typeof setTimeout> | null }).deadline = deadline;
      }
      onResponse(res, request);
    });
    request.on('error', (err) => {
      if (deadline) clearTimeout(deadline);
      fail(err instanceof HermesError ? err : new HermesError('network', `Hermes is not reachable: ${scrub((err as NodeJS.ErrnoException).code ?? err.message, options.apiKey)}`));
    });
    request.end(body ?? undefined);
    return request;
  }

  function readJson(res: http.IncomingMessage, request: http.ClientRequest, what: string): Promise<JsonResponse> {
    const deadline = (res as http.IncomingMessage & { deadline?: ReturnType<typeof setTimeout> | null }).deadline ?? null;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        if (deadline) clearTimeout(deadline);
        fn();
      };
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
          reject(new HermesError('http', scrub(`Hermes ${what} failed (${status}): ${message ?? (typeof body === 'string' ? body : 'no detail')}`, options.apiKey), { status, code }));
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
        open(req, (res, request) => {
          readJson(res, request, what).then(resolve, reject);
        }, reject, req.timeoutMs ?? options.timeoutMs);
      });
    },

    stream(req) {
      const what = `${req.method} /${req.path.join('/')}`.slice(0, 120);
      return new Promise<TextStream>((resolve, reject) => {
        open({ ...req, headers: { Accept: 'text/event-stream', ...req.headers } }, (res, request) => {
          const head = (res as http.IncomingMessage & { deadline?: ReturnType<typeof setTimeout> | null }).deadline;
          if (head) clearTimeout(head);
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            readJson(res, request, what).then(
              () => reject(new HermesError('protocol', `Hermes ${what} did not stream`)),
              reject,
            );
            return;
          }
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
        }, reject, req.timeoutMs ?? options.timeoutMs);
      });
    },

    close() {
      agent.destroy();
    },
  };
}
