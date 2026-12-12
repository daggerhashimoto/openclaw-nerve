/**
 * The HTTP side: /health, /tools/invoke, other paths, and that no credential leaves the process.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/log.js';
import { FAKE_API_KEY } from '../fake-hermes/index.js';
import { makeTempDir, removeDir, startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

function call(port: number, method: string, urlPath: string, options: { body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('GET /health', () => {
  it('is live while Hermes is, and 503 when it is not', async () => {
    h = await startHarness();
    const live = await call(h.sidecar.port, 'GET', '/health');
    expect(live.status).toBe(200);
    // What /health guarantees; the probes may add their findings under `checks`
    const body = JSON.parse(live.text) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, status: 'live', hermes: 'ok', hermesVersion: '1.0.0' });
    expect(Object.keys(body).filter((k) => !['ok', 'status', 'hermes', 'hermesVersion', 'checks'].includes(k))).toEqual([]);
    if ('checks' in body) expect(typeof body.checks).toBe('object');
    await h.fake.down();
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const down = await call(h.sidecar.port, 'GET', '/health');
    expect(down.status).toBe(503);
    expect(JSON.parse(down.text)).toMatchObject({ ok: false, status: 'hermes-unreachable' });
    await h.fake.up();
  });
});

describe('POST /tools/invoke', () => {
  it('needs the sidecar token, and answers a tool it does not have as unsupported', async () => {
    h = await startHarness();
    // A tool the sidecar does not have (an OpenClaw memory tool), so no group makes it known
    const body = JSON.stringify({ tool: 'memory_recall', args: {}, sessionKey: 'main' });
    const port = h.sidecar.port;
    expect((await call(port, 'POST', '/tools/invoke', { body })).status).toBe(401);
    expect((await call(port, 'POST', '/tools/invoke', { body, headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
    const auth = { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' };
    const unsupported = await call(port, 'POST', '/tools/invoke', { body, headers: auth });
    expect(unsupported.status).toBe(404);
    expect(JSON.parse(unsupported.text)).toEqual({ ok: false, error: { type: 'not_found', message: 'unsupported tool: memory_recall' } });
    expect((await call(port, 'POST', '/tools/invoke', { body: '{nope', headers: auth })).status).toBe(400);
    expect((await call(port, 'POST', '/tools/invoke', { body: JSON.stringify({ tool: '__proto__' }), headers: auth })).status).toBe(404);
    expect((await call(port, 'GET', '/tools/invoke', { headers: auth })).status).toBe(405);
    expect((await call(port, 'POST', '/tools/invoke', { body: 'x'.repeat(300 * 1024), headers: auth })).status).toBe(413);
  });
});

describe('other paths', () => {
  it('answers 426 at the root and 404 elsewhere', async () => {
    h = await startHarness();
    expect((await call(h.sidecar.port, 'GET', '/')).status).toBe(426);
    expect((await call(h.sidecar.port, 'GET', '/v1/runs')).status).toBe(404);
  });
});

describe('credentials', () => {
  it('never puts the Hermes key or the sidecar token in a frame, a log line, the state or the frame log', async () => {
    const lines: string[] = [];
    const secrets = [FAKE_API_KEY, TEST_TOKEN];
    const log = createLogger({ level: 'debug', secrets, sink: (line) => lines.push(line) });
    const logDir = await makeTempDir('framelog');
    const frameLog = path.join(logDir, 'frames.jsonl');
    try {
      h = await startHarness({ log, env: { HERMES_SIDECAR_FRAME_LOG: frameLog } });
      const c = await h.client();
      h.fake.store.scripts.push([{ tool: 'terminal', preview: 'echo hi', result: 'hi' }, { fail: `upstream echoed ${FAKE_API_KEY}` }]);
      await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'hi', idempotencyKey: 'secret-check' });
      await c.waitForRunEnd('secret-check');
      h.fake.failWith = 500;
      await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'fails', idempotencyKey: 'secret-check-2' }).catch(() => {});
      h.fake.failWith = null;
      await h.client({ token: 'wrong-token-0123456789' }).catch(() => null);
      // The upstream error that echoed the key reached the client scrubbed
      expect(JSON.stringify(c.streamEvents('secret-check').at(-1))).toContain('[redacted]');
      await h.sidecar.close();
      const everything = [
        ...c.frames.map((f) => JSON.stringify(f)),
        ...lines,
        readFileSync(path.join(h.stateDir, 'state.json'), 'utf8'),
        readFileSync(frameLog, 'utf8'),
      ].join('\n');
      expect(readFileSync(frameLog, 'utf8')).toContain('"[redacted]"');
      for (const secret of secrets) expect(everything).not.toContain(secret);
    } finally {
      await removeDir(logDir);
    }
  });
});

describe('the frame log', () => {
  async function withFrameLog(run: (c: Awaited<ReturnType<Harness['client']>>, file: string) => Promise<void>): Promise<string> {
    const logDir = await makeTempDir('framelog');
    const file = path.join(logDir, 'frames.jsonl');
    try {
      h = await startHarness({ env: { HERMES_SIDECAR_FRAME_LOG: file } });
      const c = await h.client();
      await run(c, file);
      await h.sidecar.close();
      return readFileSync(file, 'utf8');
    } finally {
      await removeDir(logDir);
    }
  }

  it('never keeps a rejected frame\'s text, so a credential in it is not written', async () => {
    const credential = 'pasted-credential-5f2b9c1d7e3a';
    const text = await withFrameLog(async (c) => {
      c.ws!.send(JSON.stringify({ type: 'req', id: 'bad', method: 3, params: { auth: { token: credential } } }));
      await c.waitFor(() => c.frames.some((f) => f.id === 'bad'));
    });
    expect(text).not.toContain(credential);
    expect(text).toContain('"rejected"');
  });

  it('never decides whether a request is answered: a frame too deep to log is still answered', async () => {
    const escaped: unknown[] = [];
    const onRejection = (reason: unknown) => { escaped.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const text = await withFrameLog(async (c) => {
        const depth = 20_000;
        c.ws!.send(`{"type":"req","id":"deep","method":"agents.list","params":{"x":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
        await c.waitFor(() => c.frames.some((f) => f.id === 'deep'), 5_000, 'the answer');
        expect(c.frames.find((f) => f.id === 'deep')?.ok).toBe(true);
      });
      expect(text).toContain('frame could not be logged');
      expect(escaped).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('ctx.scrub', () => {
  it('takes the Hermes key and the sidecar token out of text going to a client, and never shortens it', async () => {
    h = await startHarness();
    const long = `${'a'.repeat(300_000)} ${TEST_TOKEN} ${FAKE_API_KEY} end`;
    const out = h.sidecar.ctx.scrub(long);
    expect(out).not.toContain(TEST_TOKEN);
    expect(out).not.toContain(FAKE_API_KEY);
    expect(out.endsWith(' end')).toBe(true);
    expect(out.length).toBe(long.length - TEST_TOKEN.length - FAKE_API_KEY.length + 2 * '[redacted]'.length);
  });
});
