/**
 * The model catalog: Hermes' model options as model references (pure), the bounded reading of the
 * options answer, and the cache.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HermesError } from '../../src/hermes/http.js';
import { asModelOptions, MAX_MODELS_PER_PROVIDER, MAX_PROVIDER_ROWS, type HermesModelOptions } from '../../src/hermes/models.js';
import { buildCatalog, ModelCatalog, STALE_CATALOG_MS } from '../../src/methods/modelCatalog.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/models-models-options.json');
const captured = (JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: unknown } }).response.body;

function options(providers: HermesModelOptions['providers'], provider: string | null = null, model: string | null = null): HermesModelOptions {
  return { providers, provider, model };
}

describe('asModelOptions', () => {
  it('reads the captured answer: every provider row, only OpenCode Go with credentials', () => {
    const read = asModelOptions(captured);
    expect(read.provider).toBe('opencode-go');
    expect(read.model).toBe('deepseek-v4.1-flash');
    const runnable = read.providers.filter((p) => p.authenticated);
    expect(runnable.map((p) => [p.slug, p.name, p.isCurrent, p.models.length])).toEqual([['opencode-go', 'OpenCode Go', true, 63]]);
    expect(read.providers.length).toBeGreaterThan(40);
  });

  it('refuses anything that is not an options answer', () => {
    for (const body of [null, 'text', [], { providers: 'no' }, {}]) {
      expect(() => asModelOptions(body)).toThrow(HermesError);
    }
  });

  it('caps rows and ids, and drops values that are not short printable strings', () => {
    const rows = Array.from({ length: MAX_PROVIDER_ROWS + 5 }, (_, i) => ({ slug: `p${i}`, authenticated: true, models: ['m'] }));
    expect(asModelOptions({ providers: rows }).providers).toHaveLength(MAX_PROVIDER_ROWS);
    const many = Array.from({ length: MAX_MODELS_PER_PROVIDER + 5 }, (_, i) => `m${i}`);
    const [row] = asModelOptions({ providers: [{ slug: 'p', authenticated: true, models: [...many] }] }).providers;
    expect(row.models).toHaveLength(MAX_MODELS_PER_PROVIDER);
    const odd = asModelOptions({
      providers: [
        { slug: 'p', name: 'Name\u0007', authenticated: 'yes', models: ['ok', 7, '', 'x'.repeat(300), 'new\nline', null] },
        { slug: 'q'.repeat(300), authenticated: true, models: ['a'] },
        { authenticated: true, models: ['a'] },
        'not a row',
      ],
      provider: { not: 'a string' },
      model: 'm',
    });
    expect(odd).toEqual({ providers: [{ slug: 'p', name: null, isCurrent: false, authenticated: false, models: ['ok'] }], provider: null, model: 'm' });
  });
});

describe('buildCatalog', () => {
  it('lists the models of providers with credentials, as references, the default marked', () => {
    const catalog = buildCatalog(asModelOptions(captured));
    expect(catalog.configuredRef).toBe('opencode-go/deepseek-v4.1-flash');
    expect(catalog.models).toHaveLength(63);
    expect(catalog.models.filter((m) => m.isDefault).map((m) => m.ref)).toEqual(['opencode-go/deepseek-v4.1-flash']);
    expect(catalog.models[0]).toEqual({ ref: 'opencode-go/hy3', provider: 'opencode-go', model: 'hy3', providerName: 'OpenCode Go', isDefault: false });
  });

  it('keeps only ids that make a reference the sessions group can split back, once each', () => {
    const catalog = buildCatalog(options([
      { slug: 'openrouter', name: 'OpenRouter', isCurrent: false, authenticated: true, models: ['anthropic/claude-x', 'has space', 'trailing/', 'anthropic/claude-x', 'ok:tag@v1'] },
      { slug: 'bad slug', name: null, isCurrent: false, authenticated: true, models: ['m'] },
      { slug: 'custom:local', name: 'Local', isCurrent: false, authenticated: true, models: ['llama'] },
    ]));
    expect(catalog.models.map((m) => m.ref)).toEqual(['openrouter/anthropic/claude-x', 'openrouter/ok:tag@v1', 'custom:local/llama']);
    expect(catalog.models[0]).toMatchObject({ provider: 'openrouter', model: 'anthropic/claude-x' });
  });

  it('skips providers without credentials, but still reports their default as configured', () => {
    const catalog = buildCatalog(options([
      { slug: 'anthropic', name: 'Anthropic', isCurrent: true, authenticated: false, models: ['claude-x'] },
      { slug: 'deepseek', name: 'DeepSeek', isCurrent: false, authenticated: true, models: ['chat'] },
    ], 'anthropic', 'claude-x'));
    expect(catalog.models.map((m) => m.ref)).toEqual(['deepseek/chat']);
    expect(catalog.configuredRef).toBe('anthropic/claude-x');
  });

  it('adds a configured default its runnable provider does not list, first', () => {
    const catalog = buildCatalog(options([{ slug: 'deepseek', name: null, isCurrent: true, authenticated: true, models: ['chat'] }], 'deepseek', 'typed-in'));
    expect(catalog.models.map((m) => [m.ref, m.isDefault])).toEqual([['deepseek/typed-in', true], ['deepseek/chat', false]]);
  });

  it('has no configured reference without a default, or with one that is not a reference', () => {
    expect(buildCatalog(options([], null, null)).configuredRef).toBeNull();
    expect(buildCatalog(options([], 'p', null)).configuredRef).toBeNull();
    expect(buildCatalog(options([], 'p q', 'm')).configuredRef).toBeNull();
  });

  it('keeps a row for the configured default when the providers before it fill the cap', () => {
    const catalog = buildCatalog(options([
      { slug: 'a', name: null, isCurrent: false, authenticated: true, models: ['a1', 'a2', 'a3'] },
      { slug: 'b', name: null, isCurrent: true, authenticated: true, models: ['b1', 'dflt'] },
    ], 'b', 'dflt'), 3);
    expect(catalog.models.map((m) => [m.ref, m.isDefault])).toEqual([['a/a1', false], ['a/a2', false], ['b/dflt', true]]);
    // A default on a provider that cannot run reserves nothing
    const noRun = buildCatalog(options([
      { slug: 'a', name: null, isCurrent: false, authenticated: true, models: ['a1', 'a2', 'a3'] },
      { slug: 'b', name: null, isCurrent: true, authenticated: false, models: ['dflt'] },
    ], 'b', 'dflt'), 3);
    expect(noRun.models.map((m) => m.ref)).toEqual(['a/a1', 'a/a2', 'a/a3']);
  });

  it('stops at the model cap', () => {
    const catalog = buildCatalog(options([{ slug: 'p', name: null, isCurrent: false, authenticated: true, models: ['a', 'b', 'c'] }]), 2);
    expect(catalog.models.map((m) => m.model)).toEqual(['a', 'b']);
  });
});

describe('ModelCatalog', () => {
  const answer = options([{ slug: 'p', name: null, isCurrent: true, authenticated: true, models: ['m'] }], 'p', 'm');

  it('reads once while fresh, shares a read under way, and reads again past the ttl', async () => {
    let now = 1_000;
    let reads = 0;
    const gate = { release: () => {} };
    const catalog = new ModelCatalog(async () => {
      reads += 1;
      await new Promise<void>((resolve) => { gate.release = resolve; });
      return answer;
    }, { ttlMs: 30_000, now: () => now });
    const first = catalog.get();
    const second = catalog.get();
    await Promise.resolve();
    gate.release();
    expect((await first).catalog.configuredRef).toBe('p/m');
    expect(await second).toEqual(await first);
    expect(reads).toBe(1);
    now += 29_999;
    await catalog.get();
    expect(reads).toBe(1);
    now += 1;
    const next = catalog.get();
    await Promise.resolve();
    gate.release();
    expect(await next).toMatchObject({ stale: false, at: now });
    expect(reads).toBe(2);
  });

  it('serves the last catalog, stale, for 10 minutes while Hermes cannot be read, then fails', async () => {
    let now = 0;
    let fail = false;
    const catalog = new ModelCatalog(async () => {
      if (fail) throw new HermesError('network', 'Hermes is not reachable');
      return answer;
    }, { ttlMs: 0, now: () => now });
    await catalog.get();
    fail = true;
    now = STALE_CATALOG_MS - 1;
    expect(await catalog.get()).toMatchObject({ stale: true, at: 0 });
    now = STALE_CATALOG_MS;
    await expect(catalog.get()).rejects.toThrow('Hermes is not reachable');
  });

  it('stays stale on a cache hit after a failed refresh, until a read succeeds', async () => {
    let now = 0;
    let fail = false;
    const catalog = new ModelCatalog(async () => {
      if (fail) throw new HermesError('network', 'Hermes is not reachable');
      return answer;
    }, { ttlMs: 30_000, now: () => now });
    expect(await catalog.get()).toMatchObject({ stale: false });
    fail = true;
    now = 1_000;
    expect(await catalog.get({ fresh: true })).toMatchObject({ stale: true });
    now = 2_000;
    expect(await catalog.get()).toMatchObject({ stale: true, at: 0 });
    fail = false;
    expect(await catalog.get({ fresh: true })).toMatchObject({ stale: false, at: 2_000 });
    now = 3_000;
    expect(await catalog.get()).toMatchObject({ stale: false });
  });

  it('fails when nothing was ever read', async () => {
    const catalog = new ModelCatalog(() => Promise.reject(new HermesError('timeout', 'slow')), { ttlMs: 30_000 });
    await expect(catalog.get()).rejects.toThrow('slow');
  });
});
