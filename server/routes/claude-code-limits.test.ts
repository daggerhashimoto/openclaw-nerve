import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const rpc = vi.hoisted(() => ({ call: vi.fn() }));
const cli = vi.hoisted(() => ({ getClaudeUsage: vi.fn() }));

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => rpc.call(...args),
}));

vi.mock('../services/claude-usage.js', () => ({
  getClaudeUsage: (...args: unknown[]) => cli.getClaudeUsage(...args),
}));

// Shape of the real `usage.status` response, with an invented account. Only OpenAI
// carries windows here, as on the production Gateway.
const OPENAI_ONLY = {
  providers: [
    { provider: 'openai', displayName: 'OpenAI', plan: 'plus', windows: [{ label: '5h', usedPercent: 20, resetAt: 1796068478000 }], accountEmail: 'owner@example.test' },
  ],
};

const WITH_CLAUDE = {
  providers: [
    ...OPENAI_ONLY.providers,
    {
      provider: 'anthropic',
      displayName: 'Claude',
      plan: 'Max (20x)',
      windows: [
        { label: '5h', usedPercent: 41, resetAt: 1796068478000 },
        { label: 'Week', usedPercent: 12, resetAt: 1796593022000 },
        { label: 'Sonnet', usedPercent: 3, resetAt: 1796593022000 },
      ],
      accountEmail: 'owner@example.test',
    },
  ],
};

async function buildApp() {
  vi.resetModules();
  const mod = await import('./claude-code-limits.js');
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

async function get(app: Hono) {
  const res = await app.request('/api/claude-code-limits');
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  rpc.call.mockReset();
  cli.getClaudeUsage.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/claude-code-limits', () => {
  it('reads the Claude windows from the Gateway and never starts the CLI', async () => {
    rpc.call.mockResolvedValue(WITH_CLAUDE);
    const { status, body } = await get(await buildApp());

    expect(status).toBe(200);
    expect(body).toMatchObject({ available: true, source: 'gateway', plan: 'Max (20x)' });
    expect(body.windows.map((w: { label: string }) => w.label)).toEqual(['5h', 'Week', 'Sonnet']);
    expect(body.session_limit).toMatchObject({ used_percent: 41, left_percent: 59, resets_at_epoch: 1796068478000 });
    expect(body.weekly_limit).toMatchObject({ used_percent: 12 });
    expect(cli.getClaudeUsage).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('owner@example.test');
  });

  it('falls back to the CLI when the Gateway has no Claude windows, as an older Gateway does', async () => {
    rpc.call.mockResolvedValue(OPENAI_ONLY);
    cli.getClaudeUsage.mockResolvedValue({
      available: true,
      session_limit: { used_percent: 30, left_percent: 70, resets_at: '7:59pm (UTC)' },
      weekly_limit: { used_percent: 8, left_percent: 92, resets_at: 'Feb 18, 6:59pm' },
    });
    const { body } = await get(await buildApp());

    expect(body).toMatchObject({ available: true, source: 'claude-cli' });
    expect(body.windows.map((w: { label: string; used_percent: number }) => [w.label, w.used_percent])).toEqual([
      ['5h', 30],
      ['Week', 8],
    ]);
    expect(body.session_limit.resets_at_raw).toBe('7:59pm (UTC)');
  });

  it('reads the weekly reset the CLI prints with "at" or a comma between the date and the time', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 10, 20, 12, 0) });
    rpc.call.mockResolvedValue(OPENAI_ONLY);
    cli.getClaudeUsage.mockResolvedValue({
      available: true,
      session_limit: { used_percent: 30, left_percent: 70, resets_at: '7:59pm (UTC)' },
      weekly_limit: { used_percent: 18, left_percent: 82, resets_at: 'Nov 24 at 6:59pm (UTC)' },
    });
    const first = await get(await buildApp());
    expect(first.body.weekly_limit.resets_at_epoch).toBe(Date.UTC(2026, 10, 24, 18, 59));
    expect(first.body.windows[1]).toMatchObject({ label: 'Week', resets_at_epoch: Date.UTC(2026, 10, 24, 18, 59) });

    for (const [raw, expected] of [
      ['Nov 24 at 11pm (UTC)', Date.UTC(2026, 10, 24, 23, 0)],
      ['Nov 24, 6:59pm (UTC)', Date.UTC(2026, 10, 24, 18, 59)],
      ['Nov 24, 11pm (UTC)', Date.UTC(2026, 10, 24, 23, 0)],
    ] as const) {
      cli.getClaudeUsage.mockResolvedValue({
        available: true,
        weekly_limit: { used_percent: 18, left_percent: 82, resets_at: raw },
      });
      const { body } = await get(await buildApp());
      expect(body.weekly_limit.resets_at_epoch, raw).toBe(expected);
    }
  });

  it('also falls back without error when the Gateway lacks usage.status', async () => {
    rpc.call.mockRejectedValue(new Error('unknown method: usage.status'));
    cli.getClaudeUsage.mockResolvedValue({ available: false, reason: 'not-installed', error: 'Claude Code is not installed.' });
    const { status, body } = await get(await buildApp());
    expect(status).toBe(200);
    expect(body).toMatchObject({ available: false, reason: 'no-source', failure: 'not-installed' });
  });

  it('reports plan limits the Gateway stopped reading as late, not as gone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    rpc.call.mockResolvedValue(WITH_CLAUDE);
    cli.getClaudeUsage.mockResolvedValue({ available: false, reason: 'not-installed', error: 'Claude Code is not installed.' });
    const app = await buildApp();
    expect((await get(app)).body.available).toBe(true);

    rpc.call.mockResolvedValue({ providers: [{ provider: 'anthropic', displayName: 'Claude', windows: [], error: 'HTTP 500' }] });
    vi.setSystemTime(new Date('2026-12-20T12:01:01Z'));
    expect((await get(app)).body).toMatchObject({ available: false, reason: 'error' });
  });

  it('names a failed Gateway when there is no CLI either, instead of reading as no Claude source', async () => {
    rpc.call.mockRejectedValue(new Error('gateway not connected'));
    cli.getClaudeUsage.mockResolvedValue({ available: false, reason: 'not-installed', error: 'Claude Code is not installed.' });
    const { status, body } = await get(await buildApp());

    expect(status).toBe(200);
    expect(body).toMatchObject({ available: false, reason: 'error' });
    expect(body.error).toBe('The Gateway could not report plan limits: gateway not connected');
  });

  it('keeps a working CLI answer when the Gateway failed', async () => {
    rpc.call.mockRejectedValue(new Error('gateway not connected'));
    cli.getClaudeUsage.mockResolvedValue({
      available: true,
      session_limit: { used_percent: 30, left_percent: 70, resets_at: '7:59pm (UTC)' },
    });
    const { body } = await get(await buildApp());

    expect(body).toMatchObject({ available: true, source: 'claude-cli' });
  });

  it('says why when the CLI is there but cannot answer, so the panel can show it', async () => {
    rpc.call.mockResolvedValue(OPENAI_ONLY);
    cli.getClaudeUsage.mockResolvedValue({
      available: false,
      reason: 'first-run',
      error: 'Claude Code has not finished its first-run setup. Run claude once as the user that runs Nerve, then check again.',
    });
    const { body } = await get(await buildApp());
    expect(body).toMatchObject({ available: false, reason: 'error', failure: 'first-run' });
    expect(body.error).toMatch(/first-run setup/);
  });

  it('remembers that a CLI without a usage screen has none, instead of re-running it every 30 seconds', async () => {
    rpc.call.mockResolvedValue(OPENAI_ONLY);
    cli.getClaudeUsage.mockResolvedValue({
      available: false,
      reason: 'no-data',
      error: 'Claude Code printed no plan usage. Plan limits need a full Claude login; a setup token or an API key may not show them.',
    });
    const app = await buildApp();
    const first = await get(app);
    const second = await get(app);

    expect(first.body.error).toMatch(/full Claude login/);
    expect(second.body).toEqual(first.body);
    expect(cli.getClaudeUsage).toHaveBeenCalledTimes(1);
  });

  it('parses non-UTC IANA timezone parentheticals accurately and returns null for invalid timezones', async () => {
    const { parseClaudeResetToEpochMs } = await import('./claude-code-limits.js');
    // 2026-07-01T18:00:00Z is 2:00pm EDT (UTC-4) in America/New_York
    const now = Date.UTC(2026, 6, 1, 18, 0, 0);

    // 7:59pm EDT on 2026-07-01 is 23:59:00Z
    expect(parseClaudeResetToEpochMs('7:59pm (America/New_York)', now)).toBe(Date.UTC(2026, 6, 1, 23, 59, 0));
    // Explicit UTC keeps UTC behavior
    expect(parseClaudeResetToEpochMs('7:59pm (UTC)', now)).toBe(Date.UTC(2026, 6, 1, 19, 59, 0));
    // Unrecognized timezone returns null instead of shifting by wrong UTC offset
    expect(parseClaudeResetToEpochMs('7:59pm (Not/A_Zone)', now)).toBeNull();
  });

  it('parses month abbreviations regardless of casing', async () => {
    const { parseClaudeResetToEpochMs } = await import('./claude-code-limits.js');
    const now = Date.UTC(2026, 1, 10, 12, 0, 0);

    expect(parseClaudeResetToEpochMs('feb 13, 6:59pm (UTC)', now)).toBe(Date.UTC(2026, 1, 13, 18, 59, 0));
    expect(parseClaudeResetToEpochMs('FEB 13 at 6:59pm (UTC)', now)).toBe(Date.UTC(2026, 1, 13, 18, 59, 0));
    expect(parseClaudeResetToEpochMs('feb 13 at 7pm (UTC)', now)).toBe(Date.UTC(2026, 1, 13, 19, 0, 0));
    expect(parseClaudeResetToEpochMs('MAR 2, 8pm (UTC)', now)).toBe(Date.UTC(2026, 2, 2, 20, 0, 0));
  });
});
