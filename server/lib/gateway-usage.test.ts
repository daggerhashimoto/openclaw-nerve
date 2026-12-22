import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => ({ call: vi.fn() }));

vi.mock('./gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => rpc.call(...args),
}));

import {
  assembleReport,
  billingFor,
  calendarDate,
  fetchUsageReport,
  fetchUsageStatus,
  isUnsupportedMethodError,
  isValidTimeZone,
  parseSessionsUsage,
  parseUsageStatus,
  planProviderIds,
  rangeDates,
  resetUsageStatusCache,
} from './gateway-usage.js';

// Shapes copied from real Gateway responses (OpenClaw 2026.11.12), with invented
// numbers and an invented account.

function totals(overrides: Record<string, number | Record<string, number>> = {}) {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    missingCostEntries: 0,
    ...overrides,
  };
}

const SESSIONS_USAGE = {
  updatedAt: 1796050488643,
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  totals: totals({ totalTokens: 1_250_000_000, totalCost: 275 }),
  aggregates: {
    sessionCount: 303,
    messages: { total: 9698, user: 1521, assistant: 8177, toolCalls: 7038, toolResults: 7033, errors: 176 },
    byProvider: [
      {
        provider: 'claude-cli',
        count: 479,
        totals: totals({ input: 5_232, output: 3_621_583, cacheRead: 358_375_339, cacheWrite: 20_831_728, totalTokens: 382_833_882, totalCost: 268.96101203, missingCostEntries: 4, missingCostByModel: { 'claude-cli/claude-haiku-5-5': 4 } }),
      },
      {
        provider: 'openai',
        count: 3443,
        totals: totals({ input: 3_493_952, output: 268_810, cacheRead: 74_883_753, cacheWrite: 1_043_884, totalTokens: 79_690_399, totalCost: 6.01921675, missingCostEntries: 45, missingCostByModel: { 'openai/gpt-6-sol': 45 } }),
      },
      {
        provider: 'anthropic',
        count: 10,
        totals: totals({ input: 120, output: 40_000, cacheRead: 1_300_000, cacheWrite: 84_825, totalTokens: 1_424_945, totalCost: 0.3 }),
      },
      {
        provider: 'opencode-go',
        count: 3904,
        totals: totals({ input: 700_000_000, output: 87_071_016, totalTokens: 787_071_016 }),
      },
      { provider: 'openclaw', count: 260, totals: totals() },
    ],
    byModel: [],
  },
  cacheStatus: { status: 'fresh', cachedFiles: 313, pendingFiles: 0, staleFiles: 0, refreshedAt: 1796050491284 },
  sessions: [],
};

const USAGE_STATUS = {
  updatedAt: 1796050476244,
  providers: [
    {
      provider: 'openai',
      displayName: 'OpenAI',
      windows: [
        { label: '5h', usedPercent: 20, resetAt: 1796068478000 },
        { label: 'Week', usedPercent: 3.5, resetAt: 1796593022000 },
      ],
      plan: 'plus',
      billing: [{ type: 'balance', amount: 0, unit: 'credits' }],
      accountEmail: 'owner@example.test',
    },
  ],
};

beforeEach(() => {
  rpc.call.mockReset();
  resetUsageStatusCache();
});

describe('date ranges', () => {
  it('counts the range inclusive and ending today, the way OpenClaw does', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    expect(rangeDates('today', 'UTC', now)).toEqual({ startDate: '2026-11-30', endDate: '2026-11-30' });
    expect(rangeDates('7d', 'UTC', now)).toEqual({ startDate: '2026-11-24', endDate: '2026-11-30' });
    expect(rangeDates('30d', 'UTC', now)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-30' });
  });

  it('crosses month and year ends', () => {
    expect(rangeDates('7d', 'UTC', new Date('2027-01-03T00:30:00Z'))).toEqual({
      startDate: '2026-12-28',
      endDate: '2027-01-03',
    });
  });

  it('follows the calendar of the time zone, not UTC', () => {
    const now = new Date('2026-11-30T23:30:00Z');
    expect(calendarDate(now, 'UTC')).toBe('2026-11-30');
    expect(calendarDate(now, 'Asia/Tokyo')).toBe('2026-12-01');
    expect(calendarDate(now, 'America/Los_Angeles')).toBe('2026-11-30');
    expect(rangeDates('today', 'Asia/Tokyo', now).endDate).toBe('2026-12-01');
  });

  it('tells a real zone from a typo', () => {
    expect(isValidTimeZone('Europe/Vienna')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('billingFor', () => {
  const plans = new Set(['openai']);

  it('treats CLI runtimes as subscriptions', () => {
    expect(billingFor('claude-cli', new Set())).toBe('subscription');
    expect(billingFor('codex-cli', new Set())).toBe('subscription');
  });

  it('treats a provider with a plan and quota windows as a subscription, whatever its id alias', () => {
    expect(billingFor('openai', plans)).toBe('subscription');
    expect(billingFor('openai-codex', plans)).toBe('subscription');
    // The Gateway may name the plan by the alias and the sessions by the family.
    const aliased = planProviderIds(parseUsageStatus({
      providers: [{ provider: 'openai-codex', plan: 'pro', windows: [{ label: '5h', usedPercent: 1 }] }],
    }));
    expect(billingFor('openai', aliased)).toBe('subscription');
  });

  it('bills everything else per token', () => {
    expect(billingFor('anthropic', plans)).toBe('per-token');
    expect(billingFor('opencode-go', plans)).toBe('per-token');
    expect(billingFor('openai', new Set())).toBe('per-token');
  });
});

describe('parseUsageStatus', () => {
  it('keeps plan and windows and leaves the account email and balances behind', () => {
    const providers = parseUsageStatus(USAGE_STATUS);
    expect(providers).toEqual([
      {
        provider: 'openai',
        displayName: 'OpenAI',
        plan: 'plus',
        windows: [
          { label: '5h', used_percent: 20, left_percent: 80, resets_at_epoch: 1796068478000 },
          { label: 'Week', used_percent: 3.5, left_percent: 96.5, resets_at_epoch: 1796593022000 },
        ],
      },
    ]);
    expect(JSON.stringify(providers)).not.toContain('owner@example.test');
    expect(JSON.stringify(providers)).not.toContain('credits');
  });

  it('skips rows and windows it cannot read, and clamps percentages', () => {
    const providers = parseUsageStatus({
      providers: [
        null,
        { displayName: 'No id' },
        { provider: 'xai', windows: [{ label: 'Day', usedPercent: 140 }, { label: 'Bad' }, { usedPercent: 5 }] },
      ],
    });
    expect(providers).toEqual([
      {
        provider: 'xai',
        displayName: 'xai',
        plan: null,
        windows: [{ label: 'Day', used_percent: 100, left_percent: 0, resets_at_epoch: null }],
      },
    ]);
    expect(parseUsageStatus({})).toEqual([]);
    expect(parseUsageStatus(null)).toEqual([]);
  });

  it('counts only providers with a plan and a window as plan providers', () => {
    const ids = planProviderIds(parseUsageStatus({
      providers: [
        { provider: 'openai', plan: 'plus', windows: [{ label: '5h', usedPercent: 1 }] },
        { provider: 'openrouter', plan: null, windows: [{ label: 'Credits', usedPercent: 1 }] },
        { provider: 'venice', plan: 'pro', windows: [] },
      ],
    }));
    expect([...ids]).toEqual(['openai']);
  });
});

describe('parseSessionsUsage and assembleReport', () => {
  it('maps byProvider to rows with the Gateway token counts', () => {
    const { rows, totalErrors, cacheStatus } = parseSessionsUsage(SESSIONS_USAGE);
    expect(totalErrors).toBe(176);
    expect(cacheStatus).toBe('fresh');
    expect(rows[0]).toMatchObject({
      source: 'claude-cli',
      cost: 268.96101203,
      messageCount: 479,
      inputTokens: 5_232,
      outputTokens: 3_621_583,
      cacheReadTokens: 358_375_339,
      cacheWriteTokens: 20_831_728,
      totalTokens: 382_833_882,
      missingCostEntries: 4,
    });
  });

  it('rejects a response without byProvider', () => {
    expect(() => parseSessionsUsage({ totals: {} })).toThrow(/Unexpected sessions\.usage/);
    expect(() => parseSessionsUsage(null)).toThrow(/Unexpected sessions\.usage/);
  });

  it('reads a range with no activity as empty, not as an error', () => {
    expect(parseSessionsUsage({ aggregates: { messages: { errors: 0 } }, cacheStatus: { status: 'fresh' } })).toEqual({
      rows: [],
      totalErrors: 0,
      cacheStatus: 'fresh',
    });
  });

  it('keeps subscription estimates out of the spend total', () => {
    const { rows, totalErrors, cacheStatus } = parseSessionsUsage(SESSIONS_USAGE);
    const report = assembleReport(rows, new Set(['openai']), {
      source: 'gateway',
      range: '30d',
      totalErrors,
      cacheStatus,
    });

    const bySource = Object.fromEntries(report.entries.map((e) => [e.source, e]));
    expect(bySource['claude-cli'].billing).toBe('subscription');
    expect(bySource.openai.billing).toBe('subscription');
    expect(bySource.anthropic.billing).toBe('per-token');
    expect(bySource['opencode-go'].billing).toBe('per-token');

    expect(report.totalCost).toBe(0.3);
    expect(report.subscriptionEstimate).toBeCloseTo(268.961 + 6.0192, 3);
    expect(report.entries.map((e) => e.source)).toEqual(['claude-cli', 'openai', 'anthropic', 'opencode-go']);
    expect(report.totalMessages).toBe(479 + 3443 + 10 + 3904);
    expect(report.totalErrors).toBe(176);
  });

  it('drops OpenClaw delivery notes, which carry no model', () => {
    const { rows } = parseSessionsUsage(SESSIONS_USAGE);
    const report = assembleReport(rows, new Set(), { source: 'gateway', range: '30d' });
    expect(report.entries.map((e) => e.source)).not.toContain('openclaw');
  });

  it('marks the totals incomplete while OpenClaw refreshes its cache', () => {
    const { rows } = parseSessionsUsage(SESSIONS_USAGE);
    const fresh = assembleReport(rows, new Set(['openai']), { source: 'gateway', range: '30d', cacheStatus: 'fresh' });
    const refreshing = assembleReport(rows, new Set(['openai']), { source: 'gateway', range: '30d', cacheStatus: 'refreshing' });
    expect(fresh.incomplete).toBe(false);
    expect(refreshing.incomplete).toBe(true);
  });

  it('marks the totals incomplete when billed providers have unpriced messages, but not for subscriptions', () => {
    const { rows } = parseSessionsUsage(SESSIONS_USAGE);
    // openai bills per token here, so its 45 unpriced messages leave the spend short.
    const perToken = assembleReport(rows, new Set(), { source: 'gateway', range: '30d', cacheStatus: 'fresh' });
    expect(perToken.missingCostEntries).toBe(45);
    expect(perToken.incomplete).toBe(true);

    // On a plan, those messages do not touch the billed total.
    const onPlan = assembleReport(rows, new Set(['openai']), { source: 'gateway', range: '30d', cacheStatus: 'fresh' });
    expect(onPlan.missingCostEntries).toBe(0);
    expect(onPlan.incomplete).toBe(false);
  });
});

describe('isUnsupportedMethodError', () => {
  it('recognises what an older Gateway answers', () => {
    expect(isUnsupportedMethodError(new Error('unknown method: sessions.usage'))).toBe(true);
    expect(isUnsupportedMethodError(new Error('Method not found'))).toBe(true);
    expect(isUnsupportedMethodError(new Error('Gateway RPC timeout after 20000ms calling sessions.usage'))).toBe(false);
    expect(isUnsupportedMethodError(new Error('Gateway connection not ready'))).toBe(false);
  });
});

describe('fetchUsageStatus', () => {
  it('returns the parsed providers and caches them', async () => {
    rpc.call.mockResolvedValue(USAGE_STATUS);
    const first = await fetchUsageStatus();
    const second = await fetchUsageStatus();
    expect(first.providers[0].plan).toBe('plus');
    expect(second).toBe(first);
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(rpc.call.mock.calls[0][0]).toBe('usage.status');
  });

  it('reports a failure instead of throwing, and says when the method is missing', async () => {
    rpc.call.mockRejectedValue(new Error('unknown method: usage.status'));
    await expect(fetchUsageStatus()).resolves.toEqual({
      providers: [],
      error: 'unknown method: usage.status',
      unsupported: true,
    });

    resetUsageStatusCache();
    rpc.call.mockRejectedValue(new Error('Gateway connection not ready'));
    await expect(fetchUsageStatus()).resolves.toMatchObject({ error: 'Gateway connection not ready', unsupported: false });
  });
});

describe('fetchUsageReport', () => {
  it('asks for every agent over the range on the caller\'s calendar and applies the plans', async () => {
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') return SESSIONS_USAGE;
      if (method === 'usage.status') return USAGE_STATUS;
      throw new Error(`unexpected ${method}`);
    });

    const report = await fetchUsageReport('7d', 'Europe/Vienna');

    const usageCall = rpc.call.mock.calls.find((c) => c[0] === 'sessions.usage')!;
    expect(usageCall[1]).toEqual({
      agentScope: 'all',
      startDate: report.startDate,
      endDate: report.endDate,
      mode: 'specific',
      timeZone: 'Europe/Vienna',
      projection: 'overview',
    });
    expect(usageCall[1]).not.toHaveProperty('utcOffset');
    expect(report).toMatchObject({ source: 'gateway', range: '7d', totalCost: 0.3, incomplete: false });
    expect(JSON.stringify(report)).not.toContain('owner@example.test');
  });

  const asked = () => rpc.call.mock.calls.filter((c) => c[0] === 'sessions.usage').map((c) => c[1]);

  it.each([
    ['an older OpenClaw', "invalid sessions.usage params: at root: unexpected property 'projection'"],
    ['the Hermes sidecar', 'projection is not supported by the Hermes sidecar: Hermes keeps usage per session only'],
  ])('asks %s, which has no short report, again without it', async (_gateway, refusal) => {
    rpc.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'sessions.usage') return USAGE_STATUS;
      if ('projection' in params) throw new Error(refusal);
      return SESSIONS_USAGE;
    });

    const report = await fetchUsageReport('7d', 'UTC');

    expect(report).toMatchObject({ range: '7d', totalCost: 0.3 });
    const [short, long] = asked();
    expect(short).toEqual({ ...(long as object), projection: 'overview' });
    expect(asked()).toHaveLength(2);
  });

  it('does not ask for the long report when the short one failed for another reason', async () => {
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') throw new Error('Gateway RPC timeout after 20000ms calling sessions.usage');
      return USAGE_STATUS;
    });
    await expect(fetchUsageReport('30d', 'UTC')).rejects.toThrow(/timeout/);
    expect(asked()).toHaveLength(1);
  });

  it('still reports spend when usage.status fails, with only CLI runtimes counted as subscriptions', async () => {
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') return SESSIONS_USAGE;
      throw new Error('Gateway RPC timeout after 12000ms calling usage.status');
    });
    const report = await fetchUsageReport('30d', 'UTC');
    expect(report.entries.find((e) => e.source === 'openai')!.billing).toBe('per-token');
    expect(report.entries.find((e) => e.source === 'claude-cli')!.billing).toBe('subscription');
  });

  it('throws what the Gateway answered, for the route to tell apart', async () => {
    rpc.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.usage') throw new Error('unknown method: sessions.usage');
      return USAGE_STATUS;
    });
    await expect(fetchUsageReport('30d', 'UTC')).rejects.toThrow(/unknown method/);
  });
});
