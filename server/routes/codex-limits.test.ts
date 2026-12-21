import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const rpc = vi.hoisted(() => ({ call: vi.fn() }));
const fake = vi.hoisted(() => ({ home: '/nonexistent-nerve-test-home', codexDir: '.codex' }));

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => rpc.call(...args),
}));

vi.mock('../lib/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/constants.js')>();
  return {
    ...actual,
    get CODEX_DIR() {
      return fake.codexDir;
    },
  };
});

// The route reads ~/.codex. Point "home" at a throwaway folder so no test touches the real one.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fake.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const OPENAI_STATUS = {
  providers: [
    {
      provider: 'openai',
      displayName: 'OpenAI',
      plan: 'plus',
      windows: [
        { label: '5h', usedPercent: 20, resetAt: 1796068478000 },
        { label: 'Week', usedPercent: 3, resetAt: 1796593022000 },
      ],
      billing: [{ type: 'balance', amount: 0, unit: 'credits' }],
      accountEmail: 'owner@example.test',
    },
  ],
};

async function buildApp() {
  vi.resetModules();
  const mod = await import('./codex-limits.js');
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

async function get(app?: Hono) {
  const target = app ?? await buildApp();
  const res = await target.request('/api/codex-limits');
  return { status: res.status, body: await res.json() };
}

let tempHome: string;

beforeEach(() => {
  rpc.call.mockReset();
  tempHome = mkdtempSync(path.join(path.sep === '/' ? '/tmp' : '.', 'nerve-codex-limits-'));
  fake.home = tempHome;
  fake.codexDir = '.codex';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(tempHome, { recursive: true, force: true });
});

describe('GET /api/codex-limits', () => {
  it('shows the OpenAI 5 hour and weekly windows from the Gateway, on a host with no ~/.codex', async () => {
    rpc.call.mockResolvedValue(OPENAI_STATUS);
    const { status, body } = await get();

    expect(status).toBe(200);
    // `plan` is the field the panel reads, as the Claude route names it; `plan_type` is the documented older one.
    expect(body).toMatchObject({ available: true, source: 'gateway', plan: 'plus', plan_type: 'plus' });
    expect(body.windows).toEqual([
      { label: '5h', used_percent: 20, left_percent: 80, resets_at_epoch: 1796068478000 },
      { label: 'Week', used_percent: 3, left_percent: 97, resets_at_epoch: 1796593022000 },
    ]);
    // The older fields stay, with reset times in epoch seconds.
    expect(body.five_hour_limit).toMatchObject({ used_percent: 20, resets_at: 1796068478 });
    expect(body.weekly_limit).toMatchObject({ used_percent: 3, resets_at: 1796593022 });
    expect(JSON.stringify(body)).not.toContain('owner@example.test');
  });

  it('keeps the local Codex CLI as a fallback when the Gateway has no OpenAI windows', async () => {
    rpc.call.mockRejectedValue(new Error('unknown method: usage.status'));
    const sessions = path.join(tempHome, '.codex', 'sessions', '2026', '11');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      path.join(sessions, 'rollout.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: { primary: { used_percent: 55, resets_at: 1796068478 }, secondary: { used_percent: 9, resets_at: 1796593022 }, plan_type: 'pro' },
        },
      }) + '\n',
    );

    const { body } = await get();
    expect(body).toMatchObject({ available: true, source: 'local', plan: 'pro', plan_type: 'pro' });
    expect(body.windows.map((w: { label: string; used_percent: number }) => [w.label, w.used_percent])).toEqual([
      ['5h', 55],
      ['Week', 9],
    ]);
  });

  it('is hidden, not an error, when there is no plan anywhere', async () => {
    rpc.call.mockResolvedValue({ providers: [] });
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body).toEqual({ available: false, reason: 'no-source', error: 'No Codex data found' });
  });

  it('reports a Gateway that failed, when nothing local can stand in', async () => {
    rpc.call.mockRejectedValue(new Error('Gateway connection not ready'));
    const { body } = await get();
    expect(body).toMatchObject({ available: false, reason: 'error' });
    expect(body.error).toMatch(/Gateway connection not ready/);
  });

  it('supports absolute CODEX_DIR paths, clamps percentages, preserves numeric 0 balance, and omits missing windows', async () => {
    rpc.call.mockResolvedValue({ providers: [] });
    const absCodexDir = path.join(tempHome, 'custom-codex');
    mkdirSync(absCodexDir, { recursive: true });
    writeFileSync(
      path.join(absCodexDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'tok-123' } }),
    );
    fake.codexDir = absCodexDir;

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 105, reset_at: 1796068478 },
        },
        credits: { has_credits: true, unlimited: false, balance: 0 },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { body } = await get();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(body).toMatchObject({
      available: true,
      source: 'api',
      plan: 'plus',
      credits: { has_credits: true, unlimited: false, balance: 0 },
    });
    expect(body.windows).toEqual([
      { label: '5h', used_percent: 100, left_percent: 0, resets_at_epoch: 1796068478000 },
    ]);
    expect(body.weekly_limit).toBeUndefined();
  });

  it('does not fabricate 0% windows when neither primary nor secondary window is present', async () => {
    rpc.call.mockResolvedValue({ providers: [] });
    const sessions = path.join(tempHome, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      path.join(sessions, 'empty-windows.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: { plan_type: 'free' },
        },
      }) + '\n',
    );

    const { body } = await get();
    expect(body).toEqual({ available: false, reason: 'no-source', error: 'No Codex data found' });
  });

  it('tail-reads large local session jsonl files to extract the latest rate_limits entry', async () => {
    rpc.call.mockResolvedValue({ providers: [] });
    const sessions = path.join(tempHome, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });

    const filler = `${JSON.stringify({ type: 'noop', pad: 'a'.repeat(500) })}\n`;
    const bigPrefix = filler.repeat(700);
    const tailEntry = JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: -5, resets_at: 1796068478 },
          plan_type: 'pro',
        },
      },
    }) + '\n';
    writeFileSync(path.join(sessions, 'large.jsonl'), bigPrefix + tailEntry);

    const { body } = await get();
    expect(body).toMatchObject({ available: true, source: 'local', plan: 'pro' });
    expect(body.windows).toEqual([
      { label: '5h', used_percent: 0, left_percent: 100, resets_at_epoch: 1796068478000 },
    ]);
  });

  it('reports plan limits the Gateway stopped reading as late, not as gone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    rpc.call.mockResolvedValue(OPENAI_STATUS);
    const app = await buildApp();
    expect((await get(app)).body.available).toBe(true);

    rpc.call.mockResolvedValue({ providers: [{ provider: 'openai', displayName: 'OpenAI', windows: [], error: 'HTTP 500' }] });
    vi.setSystemTime(new Date('2026-12-20T12:01:01Z'));
    expect((await get(app)).body).toMatchObject({ available: false, reason: 'error' });
  });

  it('does not swap plan limits the Gateway stopped reading for old session files', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    const sessions = path.join(tempHome, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, 'old.jsonl'), JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 91, resets_at: 1780000000 }, plan_type: 'plus' } },
    }) + '\n');
    rpc.call.mockResolvedValue(OPENAI_STATUS);
    const app = await buildApp();
    expect((await get(app)).body).toMatchObject({ available: true, source: 'gateway' });

    rpc.call.mockResolvedValue({ providers: [{ provider: 'openai', displayName: 'OpenAI', windows: [], error: 'HTTP 500' }] });
    vi.setSystemTime(new Date('2026-12-20T12:01:01Z'));
    expect((await get(app)).body).toMatchObject({ available: false, reason: 'error' });
  });

  it('stays hidden for a provider that errors and never had plan limits, such as an API key', async () => {
    rpc.call.mockResolvedValue({ providers: [{ provider: 'openai', displayName: 'OpenAI', windows: [], error: 'Admin API key required' }] });
    expect((await get()).body).toMatchObject({ available: false, reason: 'no-source' });
  });

  it('retries a signed-in Codex CLI within 30 seconds of one failed request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    rpc.call.mockResolvedValue({ providers: [] });
    mkdirSync(path.join(tempHome, '.codex'), { recursive: true });
    writeFileSync(path.join(tempHome, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'test-token' } }));
    const usage = { plan_type: 'plus', rate_limit: { primary_window: { used_percent: 20, reset_at: 1796068478 } } };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(usage), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp();
    expect((await get(app)).body.available).toBe(true);

    fetchMock.mockImplementation(async () => new Response('busy', { status: 503 }));
    vi.setSystemTime(new Date('2026-12-20T12:05:01Z'));
    expect((await get(app)).body).toMatchObject({ available: false, reason: 'error' });

    fetchMock.mockImplementation(async () => new Response(JSON.stringify(usage), { status: 200 }));
    vi.setSystemTime(new Date('2026-12-20T12:05:32Z'));
    expect((await get(app)).body.available).toBe(true);
  });

  it('caches no-source local misses for the full 5 minute TTL instead of retrying every 30s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    rpc.call.mockResolvedValue({ providers: [] });

    const app = await buildApp();
    const first = await get(app);
    expect(first.body).toEqual({ available: false, reason: 'no-source', error: 'No Codex data found' });

    // Create local session data after initial miss; cached no-source should hold past 31s.
    const sessions = path.join(tempHome, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      path.join(sessions, 'late.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: { primary: { used_percent: 25, resets_at: 1796068478 }, plan_type: 'pro' },
        },
      }) + '\n',
    );

    vi.setSystemTime(new Date('2026-12-20T12:00:35Z'));
    const cached = await get(app);
    expect(cached.body).toEqual({ available: false, reason: 'no-source', error: 'No Codex data found' });

    vi.setSystemTime(new Date('2026-12-20T12:05:01Z'));
    const refreshed = await get(app);
    expect(refreshed.body).toMatchObject({ available: true, source: 'local', plan: 'pro' });
  });
});
