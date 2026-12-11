/**
 * Conformance for usage (HS-06): Nerve's own server code against the sidecar and a fake Hermes.
 *
 * Nerve asks for usage from its server, not the browser: `/api/tokens` (server/routes/tokens.ts)
 * through `fetchUsageReport` and `fetchUsageStatus` (server/lib/gateway-usage.ts), and the Desk's
 * hourly activity through `createAttentionActivity` (server/lib/attention-activity.ts). Here they
 * run unchanged over Nerve's real gateway RPC client (server/lib/gateway-rpc.ts, with a real
 * ed25519 device block from a temp NERVE_DATA_DIR); only Nerve's config module is mocked, to point
 * GATEWAY_URL and GATEWAY_TOKEN at the sidecar. The checks are what the usage panel shows
 * (src/features/dashboard/TokenUsage.tsx reads the `/api/tokens` answer): real token totals per
 * model, spend only where Hermes has a price, a note that the total may be short where it has
 * none, no plan limits, and activity hours for the Desk.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3999,
    sslPort: 3998,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
    sessionsDir: '/nonexistent-sessions-dir',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc, gatewayRpcCall } from '../../../../server/lib/gateway-rpc.js';
import { fetchUsageReport, fetchUsageStatus, resetUsageStatusCache, type UsageReport } from '../../../../server/lib/gateway-usage.js';
import { createAttentionActivity, HOUR_MS } from '../../../../server/lib/attention-activity.js';
import tokensApp, { resetTokenCaches } from '../../../../server/routes/tokens.js';
import { providerName } from '../../../../src/features/dashboard/usageWords.js';
import { silentLogger } from '../../src/log.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { capturedSessions, seedCapturedSession, setUsage } from '../fake-hermes/usage.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let dataDir = '';
let stateDir = '';
const DAY_MS = 86_400_000;
/** Midnight UTC today, and an hour into it that has passed (the Desk counts hours of one day). */
let dayStart = 0;

function seed(f: FakeHermes): void {
  const now = Date.now() / 1000;
  // Several sessions on one model Hermes has no price for, as captured (OpenCode Go)
  capturedSessions('hs-06-sessions-list.json').forEach((row, i) => {
    seedCapturedSession(f, row, { started_at: now - 3_600 * (i + 2), last_active: now - 60 * (i + 1) });
  });
  // One on a model it prices
  const priced = f.store.createSession({ id: 'priced_session', title: 'Priced', model: 'claude-x', lastActive: now - 30 });
  setUsage(priced, { input_tokens: 2_000, output_tokens: 300, cache_read_tokens: 10_000, api_call_count: 4, estimated_cost_usd: 0.4242, actual_cost_usd: null, message_count: 6, tool_call_count: 1 });
  // Started 40 days ago and still in use: Hermes files its usage on its start day, outside every range
  const old = f.store.createSession({ id: 'long_running', model: 'claude-x', lastActive: now - 10 });
  old.startedAt = now - 40 * 86_400;
  setUsage(old, { input_tokens: 90_000, output_tokens: 9_000, api_call_count: 40, estimated_cost_usd: 5 });
  // Agent work in one hour of today, for the Desk
  const work = f.store.createSession({ id: 'desk_work', title: 'Desk work', model: 'claude-x', lastActive: now });
  const at = (dayStart + HOUR_MS / 2) / 1000;
  const rows = [
    f.store.appendRow(work.id, { role: 'user', content: 'run the report' }),
    f.store.appendRow(work.id, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'terminal', arguments: '{}' } }] }),
    f.store.appendRow(work.id, { role: 'tool', content: '{"output": "ok"}', tool_call_id: 'c1', tool_name: 'terminal' }),
    f.store.appendRow(work.id, { role: 'assistant', content: 'Report is done.' }),
  ];
  rows.forEach((row, i) => { row.timestamp = at + i; });
  work.startedAt = at;
  work.lastActive = Math.max(at + rows.length, now - 5);
  setUsage(work, { input_tokens: 500, output_tokens: 50, api_call_count: 2, estimated_cost_usd: 0.01 });
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  // Nerve picks "today" from its own clock (gateway-usage.ts `rangeDates`): start clear of UTC
  // midnight, so the day seeded is still the day Nerve asks for when the checks run
  const toMidnight = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) + DAY_MS - Date.now();
  if (toMidnight < 15_000) await new Promise((resolve) => setTimeout(resolve, toMidnight + 50));
  dayStart = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  dataDir = await makeTempDir('nerve-data');
  stateDir = await makeTempDir('usage-conformance-state');
  process.env.NERVE_DATA_DIR = dataDir;
  fake = await startFakeHermes();
  seed(fake);
  sidecar = await startSidecar({ config: testConfig(fake, stateDir), log: silentLogger, timing: FAST_TIMING, env: {} });
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = sidecar.url;
  mutable.gatewayToken = TEST_TOKEN;
  resetUsageStatusCache();
  resetTokenCaches();
}, 30_000);

afterAll(async () => {
  closeGatewayRpc();
  await sidecar?.close();
  await fake?.close();
  for (const dir of [dataDir, stateDir]) if (dir) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
});

describe('Nerve\'s usage panel on the sidecar', () => {
  it('reads plan limits as none, with no error, so the panel shows no limits section', async () => {
    const status = await fetchUsageStatus();
    expect(status).toEqual({ providers: [] });
  });

  it('reads spend from sessions.usage: real token totals in one Hermes row, cost only where Hermes has a price', async () => {
    const report = await fetchUsageReport('30d', 'UTC');
    expect(report.source).toBe('gateway');
    // Nerve's reader takes the one row as it takes a provider: billed per token, named "Hermes" in the panel
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({
      source: 'hermes', billing: 'per-token', cost: 0.4342, messageCount: 6 + 22,
      inputTokens: 2_500 + 11_505 + 83 + 9_925 + 10_440 + 9_886, outputTokens: 350 + 775 + 11 + 91 + 38 + 65, cacheReadTokens: 10_000 + 180_096 + 11_136 + 13_440 + 768 + 13_440,
      // Hermes stores 0.0 for a provider it has no prices for: that is no price, not $0 spent
      missingCostEntries: 22,
    });
    expect(providerName(report.entries[0].source)).toBe('Hermes');
    expect(report).toMatchObject({ totalCost: 0.4342, incomplete: true, missingCostEntries: 22, subscriptionEstimate: 0 });
    // No error count is reported, and none is invented
    expect(report.totalErrors).toBe(0);
  });

  it('answers /api/tokens as the panel reads it, for each range, with no session started before it', async () => {
    const read = async (range: string): Promise<UsageReport & { error?: string }> => {
      const res = await tokensApp.request(`/api/tokens?range=${range}&tz=UTC`);
      expect(res.status).toBe(200);
      return res.json() as Promise<UsageReport & { error?: string }>;
    };
    const month = await read('30d');
    expect(month.error).toBeUndefined();
    // The long-running session's $5 is not in it: it started 40 days ago
    expect(month).toMatchObject({ source: 'gateway', range: '30d', totalCost: 0.4342, incomplete: true, missingCostEntries: 22 });
    // Today holds the sessions that started today (which ones depends on the hour the test runs)
    const today = await read('today');
    const startedToday = [...fake.store.sessions.values()].filter((s) => s.startedAt * 1000 >= dayStart);
    const cost = startedToday.reduce((n, s) => n + (Number(s.extra.estimated_cost_usd) || 0), 0);
    const unpriced = startedToday.filter((s) => s.model === 'deepseek-v4.1-flash').reduce((n, s) => n + Number(s.extra.api_call_count), 0);
    expect(today).toMatchObject({ range: 'today', totalCost: Math.round(cost * 10_000) / 10_000, missingCostEntries: unpriced, incomplete: unpriced > 0 });
    expect(today.totalCost).toBeGreaterThanOrEqual(0.01);
  });

  it('gives the Desk its hours of agent work from sessions.usage.logs', async () => {
    const activity = createAttentionActivity({ rpc: (method, params, timeoutMs) => gatewayRpcCall(method, params, timeoutMs) });
    const { agents } = await activity.get(dayStart);
    const hermes = agents.find((a) => a.agentId === 'hermes');
    expect(hermes).toBeDefined();
    // The assistant tool call, the tool result and the reply, in the first hour of the day
    expect(hermes!.hours[0]).toBe(3);
    expect(hermes!.coveredFrom).toBeNull();
    expect(hermes!.hours.length).toBe(24);
    expect(Date.now() - dayStart).toBeLessThan(DAY_MS);
  });
});
