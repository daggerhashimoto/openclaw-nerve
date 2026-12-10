/**
 * `POST /tools/invoke` as an endpoint: the token, the body, the status codes and error bodies
 * OpenClaw's endpoint answers with (Nerve tells "not available" from a failure by the 404), the
 * in-flight cap, and that no credential and no internal error text reaches the caller.
 */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { defineGroup } from '../../src/methods/context.js';
import { ErrorCodes, MethodError } from '../../src/protocol/frames.js';
import { TOOL_HANDLERS, toolFailure } from '../../src/tools/invoke.js';
import { ToolInputError } from '../../src/tools/results.js';
import { HermesError } from '../../src/hermes/http.js';
import { FAKE_API_KEY } from '../fake-hermes/index.js';
import { startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN, withGroups } from './tools-helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('POST /tools/invoke', () => {
  it('has the four tools Nerve\'s server uses, and answers memory_store and unknown tools 404', async () => {
    expect(Object.keys(TOOL_HANDLERS).sort()).toEqual(['session_status', 'sessions_history', 'sessions_list', 'subagents']);
    h = await startHarness();
    const port = h.sidecar.port;
    for (const tool of ['memory_store', 'cron', 'exec', 'sessions_spawn', 'toString', 'constructor']) {
      const answer = await invokeTool(port, { tool, args: {}, sessionKey: 'main' });
      expect(answer.status, tool).toBe(404);
      expect(answer.body).toEqual({ ok: false, error: { type: 'not_found', message: `unsupported tool: ${tool}` } });
    }
  });

  it('needs the sidecar token', async () => {
    h = await startHarness();
    const body = { tool: 'sessions_list', args: {} };
    expect((await invokeTool(h.sidecar.port, body, { token: null })).status).toBe(401);
    expect((await invokeTool(h.sidecar.port, body, { token: 'nope' })).status).toBe(401);
    expect((await invokeTool(h.sidecar.port, body, { token: FAKE_API_KEY })).status).toBe(401);
    const refused = await invokeTool(h.sidecar.port, body, { token: `${TEST_TOKEN}x` });
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual({ ok: false, error: { type: 'unauthorized', message: 'gateway token missing or invalid' } });
  });

  it('refuses a body that is not a tool call, cleanly', async () => {
    h = await startHarness();
    const port = h.sidecar.port;
    const cases: Array<[string, number, string]> = [
      ['{nope', 400, 'body must be JSON'],
      ['[]', 400, 'body must be a JSON object'],
      ['null', 400, 'body must be a JSON object'],
      ['"sessions_list"', 400, 'body must be a JSON object'],
      ['{}', 400, 'tool is required'],
      [JSON.stringify({ tool: 42 }), 400, 'tool is required'],
      [JSON.stringify({ tool: '   ' }), 400, 'tool is required'],
      [JSON.stringify({ tool: 'sessions_list', args: [] }), 400, 'args must be an object'],
      [JSON.stringify({ tool: 'sessions_list', args: 'x' }), 400, 'args must be an object'],
      [JSON.stringify({ tool: 'sessions_list', agentId: 'main' }), 400, 'agent id "main" does not match session agent "hermes"'],
      [JSON.stringify({ tool: 'sessions_list', sessionKey: 'agent:other:main' }), 400, 'session agent:other:main does not belong to agent hermes'],
      [JSON.stringify({ tool: 'sessions_list', sessionKey: 'not a key' }), 400, 'sessionKey is not a valid session key'],
      [JSON.stringify({ tool: 'sessions_list', sessionKey: 7 }), 400, 'sessionKey is required'],
    ];
    for (const [raw, status, message] of cases) {
      const answer = await invokeTool(port, null, { raw });
      expect(answer.status, raw).toBe(status);
      expect(answer.body.error, raw).toMatchObject({ type: 'invalid_request', message });
    }
    expect((await invokeTool(port, null, { method: 'GET' })).status).toBe(405);
    expect((await invokeTool(port, null, { method: 'GET' })).headers.allow).toBe('POST');
    const oversized = JSON.stringify({ tool: 'sessions_list', args: { search: 'x'.repeat(300 * 1024) } });
    // Sent without a declared length, the body is measured as it is read
    const big = await invokeTool(port, null, { raw: oversized, chunked: true });
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ ok: false, error: { type: 'too_large', message: 'request body too large' } });
    // A declared length over the cap is 413 too (the hardening may answer it before the body is read)
    expect((await invokeTool(port, null, { raw: oversized })).status).toBe(413);
    // Just under the cap, in chunks: read whole
    const fits = JSON.stringify({ tool: 'sessions_list', args: {}, padding: 'x'.repeat(250 * 1024) });
    expect((await invokeTool(port, null, { raw: fits, chunked: true })).status).toBe(200);
  });

  it('takes `name` over `tool`, `action` into the args of a tool that has one, and `sessionKey: main` or an own key', async () => {
    h = await startHarness();
    const port = h.sidecar.port;
    expect(detailsOf(await invokeTool(port, { name: 'sessions_list', tool: 'memory_store' }))).toMatchObject({ count: 1 });
    expect((await invokeTool(port, { name: 'memory_store', tool: 'sessions_list' })).status).toBe(404);
    // `action` in the body is the subagents action when args have none; args win
    expect(detailsOf(await invokeTool(port, { tool: 'subagents', action: 'list', args: {} }))).toMatchObject({ status: 'ok', action: 'list' });
    expect((await invokeTool(port, { tool: 'subagents', action: 'cancel', args: {} })).status).toBe(400);
    expect((await invokeTool(port, { tool: 'subagents', action: 'cancel', args: { action: 'list' } })).status).toBe(200);
    for (const sessionKey of [undefined, null, '', ' main ', 'main', MAIN, 'agent:hermes:direct:other']) {
      expect((await invokeTool(port, { tool: 'session_status', sessionKey, args: { sessionKey: 'main' } })).status, String(sessionKey)).toBe(200);
    }
    expect((await invokeTool(port, { tool: 'session_status', agentId: 'hermes', args: {} })).status).toBe(200);
    // The call's session is what `current` names
    const asMain = detailsOf(await invokeTool(port, { tool: 'session_status', sessionKey: '', args: { sessionKey: 'current' } }));
    expect(asMain.sessionKey).toBe(MAIN);
  });

  it('settles a body the caller stops sending, and goes on answering', async () => {
    h = await startHarness();
    const port = h.sidecar.port;
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/tools/invoke',
        headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': '1000' },
      });
      req.on('error', () => resolve());
      req.write('{"tool": "sessions_li', () => setTimeout(() => {
        req.destroy();
        resolve();
      }, 20));
    });
    expect((await invokeTool(port, { tool: 'sessions_list' })).status).toBe(200);
    // A body that only reads like the refusal is not one
    expect((await invokeTool(port, null, { raw: 'too_large' })).body.error?.message).toBe('body must be JSON');
  });

  it('answers 503 past the in-flight cap, and takes calls again once one ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    const sessions = defineGroup({
      name: 'sessions',
      handlers: {
        'sessions.list': async () => {
          entered += 1;
          await gate;
          return { ts: Date.now(), count: 0, sessions: [] };
        },
      },
    });
    h = await startHarness({ env: { HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT: '2' }, sidecar: { groups: withGroups(sessions) } });
    const port = h.sidecar.port;
    const first = invokeTool(port, { tool: 'sessions_list' });
    const second = invokeTool(port, { tool: 'sessions_list' });
    while (entered < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    const third = await invokeTool(port, { tool: 'sessions_list' });
    expect(third.status).toBe(503);
    expect(third.headers['retry-after']).toBe('1');
    expect(third.body).toEqual({ ok: false, error: { type: 'unavailable', message: 'too many tool calls in flight; try again shortly' } });
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await invokeTool(port, { tool: 'sessions_list' })).status).toBe(200);
  });

  it('refuses a cap setting out of range at startup, naming the variable only', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT: '1000' } }))
      .rejects.toThrow(/HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT must be an integer from 1 to 64/);
  });

  it('answers 503 with the reason when Hermes does not answer, and 500 without the cause for a fault', async () => {
    h = await startHarness();
    const port = h.sidecar.port;
    await h.fake.down();
    const down = await invokeTool(port, { tool: 'sessions_history', args: { sessionKey: 'agent:hermes:direct:somewhere' } });
    expect(down.status).toBe(503);
    expect(down.body.error?.type).toBe('unavailable');
    expect(down.text).not.toContain(FAKE_API_KEY);
    await h.fake.up();
    await h.close();

    const sessions = defineGroup({
      name: 'sessions',
      handlers: { 'sessions.list': async () => { throw new Error(`internal detail ${TEST_TOKEN} ${FAKE_API_KEY}`); } },
    });
    h = await startHarness({ sidecar: { groups: withGroups(sessions) } });
    const fault = await invokeTool(h.sidecar.port, { tool: 'sessions_list' });
    expect(fault.status).toBe(500);
    expect(fault.body).toEqual({ ok: false, error: { type: 'tool_error', message: 'tool execution failed' } });
  });

  it('passes on the refusal of the method behind a tool, scrubbed', async () => {
    const sessions = defineGroup({
      name: 'sessions',
      handlers: { 'sessions.list': async () => { throw new MethodError(ErrorCodes.FORBIDDEN, `not for you ${FAKE_API_KEY}`); } },
    });
    h = await startHarness({ sidecar: { groups: withGroups(sessions) } });
    const blocked = await invokeTool(h.sidecar.port, { tool: 'sessions_list' });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toEqual({ ok: false, error: { type: 'tool_call_blocked', message: 'not for you [redacted]' } });
  });
});

describe('toolFailure', () => {
  const scrub = (text: string) => text.replace('secret', '[redacted]');

  it('maps input, method and Hermes errors as the WebSocket does, and nothing else', () => {
    expect(toolFailure(new ToolInputError('limit must be an integer'), scrub)).toEqual({ status: 400, type: 'tool_error', message: 'limit must be an integer' });
    expect(toolFailure(new MethodError(ErrorCodes.INVALID_REQUEST, 'bad secret'), scrub)).toEqual({ status: 400, type: 'tool_error', message: 'bad [redacted]' });
    expect(toolFailure(new MethodError(ErrorCodes.NOT_FOUND, 'gone'), scrub)?.status).toBe(400);
    expect(toolFailure(new MethodError(ErrorCodes.UNAUTHORIZED, 'no'), scrub)?.status).toBe(403);
    expect(toolFailure(new MethodError(ErrorCodes.UNAVAILABLE, 'later'), scrub)).toEqual({ status: 503, type: 'unavailable', message: 'later' });
    expect(toolFailure(new MethodError(ErrorCodes.INTERNAL, 'oops'), scrub)).toBeNull();
    expect(toolFailure(new HermesError('http', 'Hermes GET failed (404): gone', { status: 404 }), scrub)?.status).toBe(400);
    expect(toolFailure(new HermesError('http', 'Hermes GET failed (429): slow down', { status: 429 }), scrub)?.status).toBe(503);
    expect(toolFailure(new HermesError('http', 'Hermes GET failed (502)', { status: 502 }), scrub)?.status).toBe(503);
    expect(toolFailure(new HermesError('network', 'unreachable'), scrub)?.status).toBe(503);
    expect(toolFailure(new Error('boom'), scrub)).toBeNull();
    expect(toolFailure('boom', scrub)).toBeNull();
  });
});
