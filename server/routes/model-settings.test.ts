/** Tests for the Models view's routes: what they take, and how they say no. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const lib = vi.hoisted(() => ({
  readModelSettings: vi.fn(),
  saveModelSettings: vi.fn(),
}));

vi.mock('../lib/model-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/model-settings.js')>()),
  ...lib,
}));
vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitGeneral: (_c: unknown, next: () => Promise<void>) => next(),
}));

import routes from './model-settings.js';
import { AgentListError } from '../lib/model-settings.js';
import { setGatewayMethodProbe } from '../lib/gateway-support.js';

const app = new Hono();
app.route('/', routes);

const lacks = (...absent: string[]) => setGatewayMethodProbe({
  known: (method) => absent.includes(method),
  afterConnect: async (method) => absent.includes(method),
});
const post = (body: unknown) => app.request('/api/model-settings', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const nothing = { model: null, effort: null };

beforeEach(() => {
  setGatewayMethodProbe(null);
  lib.readModelSettings.mockReset();
  lib.saveModelSettings.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('GET /api/model-settings', () => {
  it('answers with the view, and leaves the crons out where the gateway has none', async () => {
    lib.readModelSettings.mockResolvedValue({ agents: [] });
    const res = await app.request('/api/model-settings');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, agents: [] });
    expect(lib.readModelSettings).toHaveBeenLastCalledWith({ crons: true });
    lacks('cron.list');
    await app.request('/api/model-settings');
    expect(lib.readModelSettings).toHaveBeenLastCalledWith({ crons: false });
  });

  it('says what a partial gateway is missing, as an answer and not as a failure', async () => {
    lib.readModelSettings.mockRejectedValue(Object.assign(new Error('unknown method: config.get'), { gatewayUnsupported: 'config.get' }));
    const res = await app.request('/api/model-settings');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, code: 'gateway_unsupported', missing: 'config.get' });
  });

  it('passes the reason on when the gateway fails', async () => {
    lib.readModelSettings.mockRejectedValue(new Error('Gateway connection closed'));
    const res = await app.request('/api/model-settings');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'Gateway connection closed' });
    lib.readModelSettings.mockRejectedValue(new AgentListError());
    expect((await (await app.request('/api/model-settings')).json()).error).toContain('Update OpenClaw');
  });
});

describe('POST /api/model-settings', () => {
  it('saves the changes and answers each', async () => {
    const changes = [
      { target: { kind: 'main', agentId: null }, from: { model: 'a/b', effort: null }, to: { model: 'a/c', effort: 'high' } },
      { target: { kind: 'cron', id: 'j1' }, from: nothing, to: { model: 'a/c', effort: null } },
    ];
    const results = [{ ok: true }, { ok: false, code: 'changed', error: 'x' }];
    lib.saveModelSettings.mockResolvedValue(results);
    const res = await post({ changes });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, results });
    expect(lib.saveModelSettings).toHaveBeenCalledWith(changes);
  });

  it('takes only places that exist', async () => {
    const bad = [
      '{',
      {},
      { changes: [] },
      { changes: [{ target: { kind: 'chat', agentId: null }, from: nothing, to: nothing }] },
      { changes: [{ target: { kind: 'main', agentId: '../x' }, from: nothing, to: nothing }] },
      { changes: [{ target: { kind: 'main', agentId: 'a.b' }, from: nothing, to: nothing }] },
      { changes: [{ target: { kind: 'config', path: 'gateway.auth' }, from: nothing, to: nothing }] },
      { changes: [{ target: { kind: 'main', agentId: 'main' }, to: nothing }] },
    ];
    for (const body of bad) expect((await post(body)).status).toBe(400);
    expect(lib.saveModelSettings).not.toHaveBeenCalled();
  });

  it('refuses the save on a gateway whose config it cannot change', async () => {
    lacks('config.patch');
    const res = await post({ changes: [{ target: { kind: 'main', agentId: 'main' }, from: nothing, to: { model: 'a/b', effort: null } }] });
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ code: 'gateway_unsupported', missing: 'config.patch' });
    expect(lib.saveModelSettings).not.toHaveBeenCalled();
  });
});
