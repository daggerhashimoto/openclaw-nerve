import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildUrl, createHttpTransport, HermesError, type HermesTransport } from '../../src/hermes/http.js';

const KEY = 'transport-test-key-0123456789';
let server: http.Server | null = null;
let transport: HermesTransport | null = null;

afterEach(async () => {
  transport?.close();
  transport = null;
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function serve(handler: http.RequestListener): Promise<URL> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return new URL(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/prefix`);
}

describe('buildUrl', () => {
  it('encodes every segment and keeps the base prefix', () => {
    const base = new URL('http://h:1/p/work/');
    expect(buildUrl(base, ['api', 'sessions', 'a/b?c#d', 'messages'], { limit: 2, before_cursor: 'x y', skip: undefined }).toString())
      .toBe('http://h:1/p/work/api/sessions/a%2Fb%3Fc%23d/messages?limit=2&before_cursor=x+y');
  });

  it('refuses segments that would climb the path', () => {
    const base = new URL('http://h:1/');
    for (const bad of ['..', '.', '']) expect(() => buildUrl(base, ['api', bad])).toThrow(HermesError);
    expect(buildUrl(base, ['a', '..x']).pathname).toBe('/a/..x');
  });
});

describe('createHttpTransport', () => {
  it('sends the bearer key and JSON, and parses the answer', async () => {
    let seen: http.IncomingHttpHeaders = {};
    let body = '';
    const base = await serve((req, res) => {
      seen = req.headers;
      req.on('data', (c: Buffer) => { body += c; });
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ path: req.url }));
      });
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 2_000 });
    const res = await transport.request({ method: 'POST', path: ['v1', 'runs'], body: { input: 'é' }, headers: { 'Idempotency-Key': 'k' } });
    expect(res).toMatchObject({ status: 201, body: { path: '/prefix/v1/runs' } });
    expect(seen.authorization).toBe(`Bearer ${KEY}`);
    expect(seen['idempotency-key']).toBe('k');
    expect(JSON.parse(body)).toEqual({ input: 'é' });
  });

  it('turns an error envelope into a typed error without the key in it', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `conflict near ${KEY}`, code: 'idempotency_key_conflict' } }));
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 2_000 });
    const err = await transport.request({ method: 'POST', path: ['v1', 'runs'], body: {} }).catch((e: HermesError) => e);
    expect(err).toBeInstanceOf(HermesError);
    expect(err).toMatchObject({ kind: 'http', status: 409, code: 'idempotency_key_conflict' });
    expect((err as HermesError).retryable).toBe(false);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).toContain('[redacted]');
  });

  it('leaves no part of the key in an error message cut to length', async () => {
    // "Hermes POST /v1/runs failed (400): " is 35 characters: the key starts 10 before the cut at 300
    const base = await serve((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `${'f'.repeat(255)}${KEY}`, code: 'bad' } }));
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 2_000 });
    const err = await transport.request({ method: 'POST', path: ['v1', 'runs'], body: {} }).catch((e: HermesError) => e);
    expect(err).toBeInstanceOf(HermesError);
    for (let i = 0; i + 6 <= KEY.length; i++) expect((err as Error).message).not.toContain(KEY.slice(i, i + 6));
  });

  it('keeps the deadline while reading the body of a stream request that failed', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.write('{"error": {"message": "half an ans');
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 150 });
    await expect(transport.stream({ method: 'GET', path: ['v1', 'runs', 'r', 'events'], idleTimeoutMs: 60_000 }))
      .rejects.toMatchObject({ kind: 'timeout' });
  }, 3_000);

  it('times out a slow answer, reports an unreachable server, and caps a huge body', async () => {
    const base = await serve((req, res) => {
      if (req.url?.endsWith('/slow')) return; // never answers
      res.writeHead(200);
      res.end('x'.repeat(2_000));
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 80, maxResponseBytes: 1_000 });
    await expect(transport.request({ method: 'GET', path: ['slow'] })).rejects.toMatchObject({ kind: 'timeout', retryable: true });
    await expect(transport.request({ method: 'GET', path: ['big'] })).rejects.toMatchObject({ kind: 'too_large' });
    const dead = createHttpTransport({ baseUrl: new URL('http://127.0.0.1:1'), apiKey: KEY, timeoutMs: 500 });
    await expect(dead.request({ method: 'GET', path: ['health'] })).rejects.toMatchObject({ kind: 'network', retryable: true });
    dead.close();
  });

  it('answers a request while more event streams are open than the request pool holds sockets', async () => {
    const base = await serve((req, res) => {
      if (req.url?.includes('/events')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
        return; // held open, as a run's stream is
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 1_500 });
    const streams = await Promise.all(Array.from({ length: 40 }, (_v, i) => transport!.stream({ method: 'GET', path: ['v1', 'runs', `run_${i}`, 'events'], idleTimeoutMs: 30_000 })));
    const startedAt = Date.now();
    await expect(transport.request({ method: 'POST', path: ['v1', 'runs', 'run_0', 'clarify'], body: { answer: 'yes' } })).resolves.toMatchObject({ status: 200 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    for (const stream of streams) stream.close();
  });

  it('streams a body as text and lets the caller close it', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(Buffer.from([0xe6, 0xbc]));
      setTimeout(() => res.write(Buffer.from([0xa2, 0x0a])), 10);
      setTimeout(() => res.end(), 20);
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 1_000 });
    const stream = await transport.stream({ method: 'GET', path: ['s'], idleTimeoutMs: 1_000 });
    let text = '';
    for await (const chunk of stream) text += chunk;
    expect(text).toBe('漢\n');
  });

  it('ends a stream that goes quiet', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': open\n\n');
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 1_000 });
    const stream = await transport.stream({ method: 'GET', path: ['s'], idleTimeoutMs: 60 });
    const consume = async () => {
      for await (const chunk of stream) void chunk;
    };
    await expect(consume()).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('rejects a stream request answered with an error status', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Run not found: r', code: 'run_not_found' } }));
    });
    transport = createHttpTransport({ baseUrl: base, apiKey: KEY, timeoutMs: 1_000 });
    await expect(transport.stream({ method: 'GET', path: ['v1', 'runs', 'r', 'events'], idleTimeoutMs: 1_000 }))
      .rejects.toMatchObject({ kind: 'http', status: 404, code: 'run_not_found' });
  });
});
