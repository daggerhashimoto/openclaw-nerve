import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const rpc = vi.hoisted(() => ({ call: vi.fn() }));
const fake = vi.hoisted(() => ({ home: '/nonexistent-nerve-test-home' }));

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => rpc.call(...args),
}));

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

async function get() {
  vi.resetModules();
  const mod = await import('./codex-limits.js');
  const app = new Hono();
  app.route('/', mod.default);
  const res = await app.request('/api/codex-limits');
  return { status: res.status, body: await res.json() };
}

let tempHome: string;

beforeEach(() => {
  rpc.call.mockReset();
  tempHome = mkdtempSync(path.join(path.sep === '/' ? '/tmp' : '.', 'nerve-codex-limits-'));
  fake.home = tempHome;
});

afterEach(() => {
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
});
