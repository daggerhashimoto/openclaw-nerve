/**
 * status against the fake Hermes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fakeModelOptions } from '../fake-hermes/models.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type Status = { ts: number; agentId: string; model?: string; defaultModel?: string; hermes: { reachable: boolean; version: string | null } } & Record<string, unknown>;

describe('status', () => {
  it('reports Hermes\' configured default model as a reference, and no thinking level', async () => {
    h = await startHarness();
    const c = await h.client();
    const status = await c.request('status', {}) as Status;
    expect(status).toEqual({
      ts: expect.any(Number),
      agentId: 'hermes',
      model: 'opencode-go/deepseek-v4.1-flash',
      defaultModel: 'opencode-go/deepseek-v4.1-flash',
      hermes: { reachable: true, version: expect.any(String) },
    });
    // What Nerve's GatewayContext reads for the thinking level is absent, so it shows none
    for (const field of ['thinking', 'agent', 'config']) expect(status[field]).toBeUndefined();
  });

  it('follows a changed default once the cache is past', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MODELS_CACHE_MS: '0' } });
    const c = await h.client();
    expect((await c.request('status', {}) as Status).model).toBe('opencode-go/deepseek-v4.1-flash');
    fakeModelOptions(h.fake).model = 'glm-5.3';
    expect((await c.request('status', {}) as Status).model).toBe('opencode-go/glm-5.3');
  });

  it('reports no model when Hermes has none configured', async () => {
    h = await startHarness({ seed: (fake) => { fakeModelOptions(fake).model = null; } });
    const c = await h.client();
    const status = await c.request('status', {}) as Status;
    expect(status.model).toBeUndefined();
    expect(status.defaultModel).toBeUndefined();
    expect(status.hermes.reachable).toBe(true);
  });

  it('keeps the last known model, marked unreachable, while Hermes cannot be read; and none if it never could', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MODELS_CACHE_MS: '0' } });
    const c = await h.client();
    await c.request('status', {});
    h.fake.failNext('GET', '/api/model/options', 503);
    expect(await c.request('status', {})).toMatchObject({ model: 'opencode-go/deepseek-v4.1-flash', hermes: { reachable: false } });
    await h.close();

    h = await startHarness();
    const fresh = await h.client();
    h.fake.failNext('GET', '/api/model/options', 503);
    const status = await fresh.request('status', {}) as Status;
    expect(status.model).toBeUndefined();
    expect(status.hermes.reachable).toBe(false);
  });

  it('stays unreachable after a failed refresh while the catalog is cached', async () => {
    h = await startHarness();
    const c = await h.client();
    expect(await c.request('status', {})).toMatchObject({ hermes: { reachable: true } });
    h.fake.failNext('GET', '/api/model/options', 503);
    await c.request('models.list', { refresh: true });
    expect(await c.request('status', {})).toMatchObject({ model: 'opencode-go/deepseek-v4.1-flash', hermes: { reachable: false } });
    await c.request('models.list', { refresh: true });
    expect(await c.request('status', {})).toMatchObject({ hermes: { reachable: true } });
  });

  it('needs only the read scope', async () => {
    h = await startHarness();
    const c = await h.client({ scopes: ['operator.read'] });
    await expect(c.request('status', {})).resolves.toMatchObject({ agentId: 'hermes' });
    await expect(c.request('models.list', {})).resolves.toMatchObject({ models: expect.any(Array) });
  });
});
