/**
 * status and agents.list against the fake Hermes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fakeModelOptions } from '../fake-hermes/models.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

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

  it('needs only the read scope', async () => {
    h = await startHarness();
    const c = await h.client({ scopes: ['operator.read'] });
    await expect(c.request('status', {})).resolves.toMatchObject({ agentId: 'hermes' });
    await expect(c.request('models.list', {})).resolves.toMatchObject({ models: expect.any(Array) });
    await expect(c.request('agent', { message: 'x', idempotencyKey: 'k' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('agents.list', () => {
  it('names the agent Hermes by default, under the configured id', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AGENT_ID: 'nous' } });
    const c = await h.client();
    const result = await c.request('agents.list', {});
    expectValidPayload('hs-02', 'AgentsListResult', result);
    expect(result).toEqual({
      defaultId: 'nous',
      mainKey: 'main',
      scope: 'per-sender',
      agents: [{ id: 'nous', name: 'Hermes', identity: { name: 'Hermes', emoji: '☤' } }],
    });
  });

  it('takes the name from HERMES_SIDECAR_AGENT_NAME', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'Ada Lovelace' } });
    const c = await h.client();
    const result = await c.request('agents.list', {}) as { agents: Array<{ id: string; name: string; identity: { name: string } }> };
    expectValidPayload('hs-02', 'AgentsListResult', result);
    expect(result.agents).toEqual([{ id: 'hermes', name: 'Ada Lovelace', identity: { name: 'Ada Lovelace', emoji: '☤' } }]);
  });

  it('refuses a name that is not printable text, naming the variable and not the value', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'bad\u0007name' } })).rejects.toThrow(/HERMES_SIDECAR_AGENT_NAME must be printable text/);
    await expect(startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'x'.repeat(65) } })).rejects.toThrow(/HERMES_SIDECAR_AGENT_NAME must be at most 64 characters/);
  });
});
