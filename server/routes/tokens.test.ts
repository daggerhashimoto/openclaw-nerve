import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const rpc = vi.hoisted(() => ({ call: vi.fn() }));
const cfg = vi.hoisted(() => ({ sessionsDir: '' }));

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => rpc.call(...args),
}));

vi.mock('../lib/config.js', () => ({
  config: {
    get sessionsDir() {
      return cfg.sessionsDir;
    },
  },
}));

vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
}));

import tokensRoute, { resetTokenCaches } from './tokens.js';
import { resetUsageStatusCache } from '../lib/gateway-usage.js';

// Shapes of the real Gateway responses, with invented numbers and account.
const totals = (extra: Record<string, number> = {}) => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, totalCost: 0, missingCostEntries: 0, ...extra,
});

function sessionsUsage(status = 'fresh') {
  return {
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    aggregates: {
      messages: { total: 10, errors: 2 },
      byProvider: [
        { provider: 'claude-cli', count: 8, totals: totals({ input: 10, output: 500, cacheRead: 9_000, totalTokens: 9_510, totalCost: 12 }) },
        { provider: 'openrouter', count: 4, totals: totals({ input: 4_000, output: 800, totalTokens: 4_800, totalCost: 1.5 }) },
      ],
    },
    cacheStatus: { status },
  };
}

const USAGE_STATUS = {
  providers: [{ provider: 'openai', displayName: 'OpenAI', plan: 'plus', windows: [{ label: '5h', usedPercent: 10, resetAt: 1 }], accountEmail: 'owner@example.test' }],
};

function app() {
  const a = new Hono();
  a.route('/', tokensRoute);
  return a;
}

const tempDirs: string[] = [];

beforeEach(() => {
  rpc.call.mockReset();
  resetTokenCaches();
  resetUsageStatusCache();
  cfg.sessionsDir = path.join(os.tmpdir(), 'nerve-tokens-test-missing');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gatewayAnswers(usage: unknown = sessionsUsage()) {
  rpc.call.mockImplementation(async (method: string) => {
    if (method === 'sessions.usage') return usage;
    if (method === 'usage.status') return USAGE_STATUS;
    throw new Error(`unexpected ${method}`);
  });
}

describe('GET /api/tokens', () => {
  it('reports the last 30 days from the Gateway, with spend billed per token apart from plans', async () => {
    gatewayAnswers();
    const res = await app().request('/api/tokens');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      source: 'gateway',
      range: '30d',
      totalCost: 1.5,
      subscriptionEstimate: 12,
      totalErrors: 2,
      incomplete: false,
    });
    expect(body.entries.map((e: { source: string; billing: string }) => [e.source, e.billing])).toEqual([
      ['claude-cli', 'subscription'],
      ['openrouter', 'per-token'],
    ]);
    expect(JSON.stringify(body)).not.toContain('owner@example.test');
  });

  it('passes the range and time zone to the Gateway and reads no transcript files', async () => {
    gatewayAnswers();
    // A transcript on disk must not matter when the Gateway answers.
    const root = mkdtempSync(path.join(os.tmpdir(), 'nerve-tokens-test-'));
    tempDirs.push(root);
    const sessions = path.join(root, 'agents', 'main', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, 'old.jsonl'), `${JSON.stringify({ type: 'message', message: { provider: 'ghost', usage: { input: 1, output: 1, cost: { total: 99 } } } })}\n`);
    cfg.sessionsDir = sessions;

    const res = await app().request('/api/tokens?range=today&tz=Asia/Tokyo');
    const body = await res.json();

    const call = rpc.call.mock.calls.find((c) => c[0] === 'sessions.usage')!;
    expect(call[1]).toMatchObject({ agentScope: 'all', mode: 'specific', timeZone: 'Asia/Tokyo' });
    expect(call[1].startDate).toBe(call[1].endDate);
    expect(body.range).toBe('today');
    expect(body.entries.map((e: { source: string }) => e.source)).not.toContain('ghost');
  });

  it('refuses an unknown range and falls back to the server time zone for a bad one', async () => {
    gatewayAnswers();
    expect((await app().request('/api/tokens?range=1y')).status).toBe(400);

    await app().request('/api/tokens?range=7d&tz=Mars/Olympus');
    const call = rpc.call.mock.calls.find((c) => c[0] === 'sessions.usage')!;
    expect(call[1].timeZone).not.toBe('Mars/Olympus');
  });

  it('serves repeat requests from the cache, and refreshes sooner while OpenClaw is still refreshing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    gatewayAnswers(sessionsUsage('refreshing'));

    const first = await (await app().request('/api/tokens')).json();
    expect(first.incomplete).toBe(true);
    expect(first.cacheStatus).toBe('refreshing');
    await app().request('/api/tokens');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-11-30T12:00:31Z'));
    await app().request('/api/tokens');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(2);
  });

  it('falls back to the transcript scan only when the Gateway lacks sessions.usage', async () => {
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') throw new Error('unknown method: sessions.usage');
      throw new Error('unknown method: usage.status');
    });
    const root = mkdtempSync(path.join(os.tmpdir(), 'nerve-tokens-test-'));
    tempDirs.push(root);
    const sessions = path.join(root, 'agents', 'main', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      path.join(sessions, 'a.jsonl'),
      [
        { type: 'message', message: { provider: 'openrouter', usage: { input: 100, output: 20, cost: { total: 0.75 } } } },
        { type: 'error', provider: 'openrouter' },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    cfg.sessionsDir = sessions;

    const res = await app().request('/api/tokens?range=7d');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body).toMatchObject({ source: 'files', range: 'all', totalCost: 0.75, totalInput: 100, totalOutput: 20 });
    expect(body.entries[0]).toMatchObject({ source: 'openrouter', errorCount: 1, billing: 'per-token' });
  });

  it('says why when the Gateway fails, instead of reading as $0', async () => {
    rpc.call.mockRejectedValue(new Error('Gateway connection not ready'));
    const res = await app().request('/api/tokens');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ source: 'gateway', error: 'Gateway connection not ready', entries: [], totalCost: 0 });
  });

  it('keeps showing the last good report, marked stale, when a later refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    gatewayAnswers();
    await app().request('/api/tokens');

    vi.setSystemTime(new Date('2026-11-30T12:02:00Z'));
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') throw new Error('Gateway RPC timeout after 20000ms calling sessions.usage');
      return USAGE_STATUS;
    });
    const body = await (await app().request('/api/tokens')).json();
    expect(body).toMatchObject({ stale: true, totalCost: 1.5 });
    expect(body.error).toMatch(/timeout/);
  });

  it('preserves real fetch updatedAt on cached and stale responses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetchedAt = new Date('2026-11-30T12:00:00Z').getTime();
    vi.setSystemTime(fetchedAt);
    gatewayAnswers();

    const first = await (await app().request('/api/tokens')).json();
    expect(first.updatedAt).toBe(fetchedAt);

    vi.setSystemTime(fetchedAt + 20_000);
    const cached = await (await app().request('/api/tokens')).json();
    expect(cached.updatedAt).toBe(fetchedAt);

    vi.setSystemTime(fetchedAt + 120_000);
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') throw new Error('Gateway timeout');
      return USAGE_STATUS;
    });
    const stale = await (await app().request('/api/tokens')).json();
    expect(stale.stale).toBe(true);
    expect(stale.updatedAt).toBe(fetchedAt);
  });

  it('evicts only the least-recently-used view when exceeding the cache cap', async () => {
    gatewayAnswers();
    const zones = [
      'UTC',
      'America/New_York',
      'America/Chicago',
      'America/Denver',
      'America/Los_Angeles',
      'America/Toronto',
      'America/Sao_Paulo',
      'Europe/London',
      'Europe/Paris',
      'Europe/Berlin',
      'Europe/Rome',
      'Europe/Madrid',
      'Asia/Tokyo',
      'Asia/Seoul',
      'Asia/Singapore',
      'Australia/Sydney',
    ];

    const instance = app();
    for (const tz of zones) {
      await instance.request(`/api/tokens?range=30d&tz=${encodeURIComponent(tz)}`);
    }
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(16);

    // Touch UTC so America/New_York becomes the oldest entry.
    await instance.request('/api/tokens?range=30d&tz=UTC');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(16);

    // A 17th timezone should evict only America/New_York, leaving UTC and Europe/London cached.
    await instance.request('/api/tokens?range=30d&tz=Pacific/Auckland');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(17);

    await instance.request('/api/tokens?range=30d&tz=UTC');
    await instance.request('/api/tokens?range=30d&tz=Europe/London');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(17);

    await instance.request('/api/tokens?range=30d&tz=America/New_York');
    expect(rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage')).toHaveLength(18);
  });
});
