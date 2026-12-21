/** Tests for API key status and persistence routes. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

describe('api-keys routes', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockDeps(overrides: { mimoKey?: string } = {}) {
    const mockConfig: Record<string, unknown> = {
      openaiApiKey: '',
      replicateApiToken: '',
      mimoApiKey: overrides.mimoKey || '',
    };
    const writeEnvKey = vi.fn(async () => {});

    vi.doMock('../lib/config.js', () => ({
      config: mockConfig,
    }));

    vi.doMock('../lib/env-file.js', () => ({
      writeEnvKey,
    }));

    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    return { mockConfig, writeEnvKey };
  }

  async function buildApp() {
    const mod = await import('./api-keys.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  it('reports xiaomiKeySet from config', async () => {
    mockDeps({ mimoKey: 'sk-mimo' });
    const app = await buildApp();

    const res = await app.request('/api/keys');
    expect(res.status).toBe(200);

    const json = await res.json() as Record<string, unknown>;
    expect(json.xiaomiKeySet).toBe(true);
  });

  it('writes MIMO_API_KEY from mimoApiKey input', async () => {
    mockDeps();
    const app = await buildApp();

    const res = await app.request('/api/keys', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimoApiKey: 'sk-mimo' }),
    });

    expect(res.status).toBe(200);

    const json = await res.json() as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.xiaomiKeySet).toBe(true);
  });

  it('validates all keys upfront so an invalid second key does not partially write or mutate config', async () => {
    const { mockConfig, writeEnvKey } = mockDeps();
    const app = await buildApp();

    const nonStringRes = await app.request('/api/keys', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openaiKey: 'sk-valid', replicateToken: 12345 }),
    });
    expect(nonStringRes.status).toBe(400);
    expect(writeEnvKey).not.toHaveBeenCalled();
    expect(mockConfig.openaiApiKey).toBe('');

    const multilineRes = await app.request('/api/keys', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openaiKey: 'sk-valid', mimoApiKey: 'line1\nline2' }),
    });
    expect(multilineRes.status).toBe(400);
    expect(writeEnvKey).not.toHaveBeenCalled();
    expect(mockConfig.openaiApiKey).toBe('');

    const arrayRes = await app.request('/api/keys', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['sk-valid']),
    });
    expect(arrayRes.status).toBe(400);
    expect(writeEnvKey).not.toHaveBeenCalled();
  });
});
