/**
 * models.list against the fake Hermes, whose model options are the capture
 * test/fixtures/models-models-options.json (Hermes v1.0.0): OpenCode Go with credentials and 63
 * models, every other provider without, default opencode-go / deepseek-v4.1-flash.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fakeModelOptions } from '../fake-hermes/models.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type Row = { id: string; name: string; provider: string; providerName?: string; available: boolean; tags?: string[] };

const optionReads = () => h.fake.requests.filter((r) => r.path === '/api/model/options');

describe('models.list', () => {
  it('lists every model of the providers Hermes can run, as <provider>/<model>, the default tagged', async () => {
    h = await startHarness();
    const c = await h.client();
    const params = { includeDetails: true, agentId: 'hermes' };
    expectValidPayload('models', 'ModelsListParams', params);
    const result = await c.request('models.list', params) as { models: Row[] };
    expectValidPayload('models', 'ModelsListResult', result);
    expect(result.models).toHaveLength(63);
    expect(result.models.every((m) => m.provider === 'opencode-go' && m.id === `opencode-go/${m.name}` && m.available === true)).toBe(true);
    expect(result.models.every((m) => m.providerName === 'OpenCode Go')).toBe(true);
    const tagged = result.models.filter((m) => m.tags?.includes('default'));
    expect(tagged).toEqual([{ id: 'opencode-go/deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', provider: 'opencode-go', providerName: 'OpenCode Go', available: true, tags: ['default'] }]);
    // Hermes was asked without the setup rows of providers it has no credentials for
    expect(optionReads()[0].query).toEqual({ include_unconfigured: 'false' });
  });

  it('lists only providers Hermes says it holds credentials for, and only ids that make a reference', async () => {
    h = await startHarness({
      seed: (fake) => {
        const options = fakeModelOptions(fake);
        // A row that does not say `authenticated: true` is not known to run (the fake drops only `false` rows)
        options.providers.push({ slug: 'anthropic-x', name: 'No Key', models: ['claude-x'] });
        options.providers.push({ slug: 'deepseek', name: 'DeepSeek', authenticated: true, models: ['deepseek-chat', 'bad id with spaces', 'deepseek-chat'] });
      },
    });
    const c = await h.client();
    const result = await c.request('models.list', { provider: 'deepseek' }) as { models: Row[] };
    // Ids that cannot round-trip as a reference are dropped, and duplicates listed once
    expect(result.models).toEqual([{ id: 'deepseek/deepseek-chat', name: 'deepseek-chat', provider: 'deepseek', providerName: 'DeepSeek', available: true }]);
    const all = await c.request('models.list', {}) as { models: Row[] };
    expect(all.models.some((m) => m.provider === 'anthropic-x')).toBe(false);
    expect(all.models).toHaveLength(64);
  });

  it('lists a configured default its provider row does not name', async () => {
    h = await startHarness({
      seed: (fake) => {
        const options = fakeModelOptions(fake);
        options.model = 'my-custom-model';
      },
    });
    const c = await h.client();
    const result = await c.request('models.list', {}) as { models: Row[] };
    expect(result.models[0]).toEqual({ id: 'opencode-go/my-custom-model', name: 'my-custom-model', provider: 'opencode-go', providerName: 'OpenCode Go', available: true, tags: ['default'] });
    expect(result.models).toHaveLength(64);
  });

  it('caches the catalog, reads again on refresh, and keeps the last one while Hermes cannot be read', async () => {
    h = await startHarness();
    const c = await h.client();
    await c.request('models.list', {});
    await c.request('models.list', {});
    expect(optionReads()).toHaveLength(1);
    await c.request('models.list', { refresh: true });
    expect(optionReads()).toHaveLength(2);
    h.fake.failNext('GET', '/api/model/options', 503);
    const kept = await c.request('models.list', { refresh: true }) as { models: Row[] };
    expect(kept.models).toHaveLength(63);
    expect(optionReads()).toHaveLength(3);
  });

  it('fails when Hermes cannot be read and no catalog is known, so Nerve falls back to its config', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.failNext('GET', '/api/model/options', 500, { code: 'model_options_failed' });
    await expect(c.request('models.list', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('refuses another agent\'s catalog and another agent\'s session', async () => {
    h = await startHarness();
    const c = await h.client();
    await expect(c.request('models.list', { agentId: 'main' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'unknown agent id: main' });
    await expect(c.request('models.list', { sessionKey: 'agent:main:main' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(c.request('models.list', { sessionKey: 'agent:hermes:main' })).resolves.toMatchObject({ models: expect.any(Array) });
    expect(optionReads()).toHaveLength(1);
  });

  it('honours HERMES_SIDECAR_MODELS_CACHE_MS=0 (read every time)', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_MODELS_CACHE_MS: '0' } });
    const c = await h.client();
    await c.request('models.list', {});
    await c.request('models.list', {});
    expect(optionReads()).toHaveLength(2);
  });
});
