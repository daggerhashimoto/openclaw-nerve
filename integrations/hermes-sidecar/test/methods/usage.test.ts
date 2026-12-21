/**
 * Usage against a fake Hermes: `sessions.usage`, `sessions.usage.logs`, `usage.status`.
 *
 * Session rows are seeded from captures of Hermes v1.0.0 (test/fixtures/usage-*.json) through the
 * fake's usage area, with their start and last activity moved to times the test needs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// Nerve's usage reader is imported below; its config module is mocked, as in the conformance tests
vi.mock('../../../../server/lib/config.js', () => ({
  config: { auth: false, host: '127.0.0.1', port: 3999, gatewayToken: '', gatewayUrl: 'http://127.0.0.1:1' },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

import { findProviderWindows, parseUsageStatus, planProviderIds } from '../../../../server/lib/gateway-usage.js';
import { FAKE_API_KEY, type FakeHermes } from '../fake-hermes/index.js';
import { capturedSessions, seedCapturedSession, setUsage } from '../fake-hermes/usage.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';
import type { SidecarContext } from '../../src/methods/context.js';
import { readListing } from '../../src/methods/usage.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const DAY = 86_400;
const nowSec = () => Date.now() / 1000;
/** The UTC calendar day of a time in ms. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The request Nerve's usage panel sends (server/lib/gateway-usage.ts `fetchUsageReport`), for the
 * last `days` days in UTC ending on the day of `nowMs`. A test that cares which day it is passes
 * the time it seeded with, so a run across midnight asks for the days it seeded.
 */
function nerveRequest(days: number, nowMs = Date.now()): { agentScope: string; startDate: string; endDate: string; mode: string; timeZone: string } {
  const params = { agentScope: 'all', startDate: dayOf(nowMs - (days - 1) * DAY * 1000), endDate: dayOf(nowMs), mode: 'specific', timeZone: 'UTC' };
  expectValidPayload('usage', 'SessionsUsageParams', params);
  return params;
}

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; totalCost: number; missingCostEntries: number };
type Report = {
  startDate: string;
  endDate: string;
  totals: Totals;
  sessions: Array<{ key: string; sessionId: string; usage: Totals }>;
  aggregates: { sessionCount: number; byProvider: Array<{ provider: string; count: number; totals: Totals }>; messages: Record<string, number> };
  cacheStatus: { status: string };
  partial?: { reason: string; message: string };
};

/** The session-list reads usage made (the chat core's own reads leave out children). */
const listReads = (fake: FakeHermes) => fake.requests.filter((r) => r.path === '/api/sessions' && r.method === 'GET' && r.query.include_children === 'true');

/** Several sessions and models: the captured rows (OpenCode Go, no prices) plus one priced model. */
function seedFleet(fake: FakeHermes): void {
  const now = nowSec();
  const rows = capturedSessions('usage-sessions-list.json');
  rows.forEach((row, i) => seedCapturedSession(fake, row, { started_at: now - 3_600 * (i + 1), last_active: now - 60 * (i + 1) }));
  const priced = fake.store.createSession({ id: 'priced_session', title: 'Priced', model: 'claude-x', lastActive: now - 30 });
  setUsage(priced, { input_tokens: 2_000, output_tokens: 300, cache_read_tokens: 10_000, api_call_count: 4, estimated_cost_usd: 0.42, actual_cost_usd: null, message_count: 6, tool_call_count: 1 });
  // Started 40 days ago, still active: Hermes files its usage on its start day, outside 30 days
  const old = seedCapturedSession(fake, rows[0], { id: 'long_running', started_at: now - 40 * DAY, last_active: now - 10 });
  old.model = 'glm-5.3';
}

describe('sessions.usage', () => {
  it('answers Nerve\'s request with the real totals in one row, and Hermes\' unknown cost as entries with no price', async () => {
    h = await startHarness({ seed: seedFleet });
    const c = await h.client();
    const request = nerveRequest(30);
    const report = await c.request('sessions.usage', request) as Report;
    expect(report).toMatchObject({ startDate: request.startDate, endDate: request.endDate, cacheStatus: { status: 'fresh' } });
    // One row, whatever model each session recorded
    expect(report.aggregates.byProvider).toEqual([{ provider: 'hermes', count: 4 + 16 + 1 + 2 + 1 + 2, totals: report.totals }]);
    expect(report.totals).toMatchObject({
      input: 2_000 + 11_505 + 83 + 9_925 + 10_440 + 9_886,
      output: 300 + 775 + 11 + 91 + 38 + 65,
      totalCost: 0.42,
      // Every model call of an unpriced session is an entry with no price, never a $0 that looks known
      missingCostEntries: 16 + 1 + 2 + 1 + 2,
    });
    expect(report.totals.totalCost).toBe(0.42);
    expect(report.aggregates.sessionCount).toBe(6);
    // The long-running session started outside the range
    expect(report.sessions.map((s) => s.sessionId)).not.toContain('long_running');
    expect(report.sessions[0]).toMatchObject({ key: 'agent:hermes:direct:priced_session', sessionId: 'priced_session' });
    // One read of Hermes' list, children included
    expect(listReads(h.fake).map((r) => r.query)).toEqual([{ limit: '200', offset: '0', include_children: 'true' }]);
  });

  it('names no model for usage it cannot place: one conversation whose turns ran on two models', async () => {
    // The release soak: the main conversation ran 16 turns on deepseek-v4.1-flash and 15 on glm-5.3.
    // Hermes' session row records one model, the first it accounted, whatever later turns ran on
    // (persistence/sqlite/conversation/_store/usage.py:166-176), so the row cannot say which turns
    // were which. Another session ran 1 call on glm-5.3.
    h = await startHarness({
      seed: (fake) => {
        const now = nowSec();
        const main = fake.store.createSession({ id: 'soak_main', model: 'deepseek-v4.1-flash', lastActive: now - 60 });
        setUsage(main, { input_tokens: 31_000, output_tokens: 3_100, api_call_count: 107, estimated_cost_usd: 0, actual_cost_usd: null, message_count: 74 });
        const other = fake.store.createSession({ id: 'other_glm', model: 'glm-5.3', lastActive: now - 30 });
        setUsage(other, { input_tokens: 500, output_tokens: 20, api_call_count: 1, estimated_cost_usd: 0, actual_cost_usd: null, message_count: 2 });
      },
    });
    const c = await h.client();
    const report = await c.request('sessions.usage', nerveRequest(30)) as Report & { aggregates: { byModel: unknown[] } };
    // One row for all of it, under no model's name
    expect(report.aggregates.byProvider).toEqual([{ provider: 'hermes', count: 108, totals: report.totals }]);
    expect(report.aggregates.byModel).toEqual([]);
    expect(report.totals).toMatchObject({ input: 31_500, output: 3_120, missingCostEntries: 108 });
    // Session rows do not carry the model either: for soak_main it would name one of two
    expect(report.sessions.every((s) => !('model' in s))).toBe(true);
  });

  it('counts by start day: today holds only what started today', async () => {
    // One clock for the seed and the requests: the day seeded is the day asked for
    const seededAt = Date.now();
    const midnight = Date.parse(`${dayOf(seededAt)}T00:00:00Z`) / 1000;
    h = await startHarness({
      seed: (fake) => {
        const now = seededAt / 1000;
        const today = fake.store.createSession({ id: 'today_one', model: 'm', lastActive: now });
        // Midnight itself is the first instant of the day, so this holds a second after midnight too
        today.startedAt = midnight;
        setUsage(today, { input_tokens: 10, output_tokens: 1, api_call_count: 1, estimated_cost_usd: 0.01 });
        const yesterday = fake.store.createSession({ id: 'yesterday_one', model: 'm', lastActive: now });
        yesterday.startedAt = midnight - 60;
        setUsage(yesterday, { input_tokens: 100, output_tokens: 10, api_call_count: 1, estimated_cost_usd: 0.1 });
      },
    });
    const c = await h.client();
    const today = await c.request('sessions.usage', nerveRequest(1, seededAt)) as Report;
    expect(today.sessions.map((s) => s.sessionId)).toEqual(['today_one']);
    expect(today.totals).toMatchObject({ input: 10, totalCost: 0.01 });
    const week = await c.request('sessions.usage', nerveRequest(7, seededAt)) as Report;
    expect(week.totals).toMatchObject({ input: 110, totalCost: 0.11 });
  });

  it('reads only the recent part of the list, and once for every range while the read is fresh', async () => {
    h = await startHarness({
      seed: (fake) => {
        const now = nowSec();
        for (let i = 0; i < 450; i++) {
          const recent = i < 10;
          const at = recent ? now - 60 * (i + 1) : now - 100 * DAY - i;
          const s = fake.store.createSession({ id: `s${String(i).padStart(3, '0')}`, model: 'm', lastActive: at });
          setUsage(s, { input_tokens: 1, output_tokens: 1, api_call_count: 1, estimated_cost_usd: 0.001 });
        }
      },
    });
    const c = await h.client();
    const week = await c.request('sessions.usage', nerveRequest(7)) as Report;
    expect(week.aggregates.sessionCount).toBe(10);
    // Page one has the 10 recent sessions, page two none: the read stops there
    expect(listReads(h.fake).map((r) => r.query.offset)).toEqual(['0', '200']);
    // Shorter ranges are answered from that read; a longer one reads deeper
    await c.request('sessions.usage', nerveRequest(1));
    await c.request('sessions.usage', nerveRequest(7));
    expect(listReads(h.fake)).toHaveLength(2);
    const all = await c.request('sessions.usage', { agentScope: 'all', range: 'all' }) as Report;
    expect(all.aggregates.sessionCount).toBe(450);
    expect(listReads(h.fake).map((r) => r.query.offset)).toEqual(['0', '200', '0', '200', '400']);
  });

  it('reads again every time with the cache off, and says when the session cap cut the read short', async () => {
    h = await startHarness({
      env: { HERMES_SIDECAR_USAGE_CACHE_MS: '0', HERMES_SIDECAR_USAGE_MAX_SESSIONS: '200' },
      seed: (fake) => {
        const now = nowSec();
        for (let i = 0; i < 250; i++) {
          const s = fake.store.createSession({ id: `r${i}`, model: 'm', lastActive: now - i });
          setUsage(s, { input_tokens: 1, output_tokens: 1, api_call_count: 1, estimated_cost_usd: 0.001 });
        }
      },
    });
    const c = await h.client();
    const first = await c.request('sessions.usage', nerveRequest(30)) as Report;
    expect(first.aggregates.sessionCount).toBe(200);
    expect(first.cacheStatus).toEqual({ status: 'partial' });
    expect(first.partial).toMatchObject({ reason: 'session-limit', message: expect.stringContaining('200 most recently active') });
    await c.request('sessions.usage', nerveRequest(30));
    expect(listReads(h.fake).length).toBe(4);
  });

  it('is whole when the cap is reached and only sessions older than the range are left', async () => {
    h = await startHarness({
      env: { HERMES_SIDECAR_USAGE_MAX_SESSIONS: '200' },
      seed: (fake) => {
        const now = nowSec();
        for (let i = 0; i < 300; i++) {
          const s = fake.store.createSession({ id: `c${i}`, model: 'm', lastActive: i < 200 ? now - i : now - 200 * DAY - i });
          setUsage(s, { input_tokens: 1, output_tokens: 1, api_call_count: 1, estimated_cost_usd: 0.001 });
        }
      },
    });
    const c = await h.client();
    const report = await c.request('sessions.usage', nerveRequest(30)) as Report;
    expect(report.aggregates.sessionCount).toBe(200);
    expect(report.cacheStatus).toEqual({ status: 'fresh' });
    expect(report.partial).toBeUndefined();
  });

  it('says a conversation\'s totals may be short when its compression chain is longer than it reads', async () => {
    // seg0 (9 days ago) ... seg9 (now), one a day; each segment from seg1 on continues the one before
    // after compression. seg0 ended `branched`: seg1 was forked from it, so seg0 is another conversation.
    const seededAt = Date.now();
    h = await startHarness({
      seed: (fake) => {
        for (let i = 0; i < 10; i++) {
          const started = seededAt / 1000 - (9 - i) * DAY;
          const s = fake.store.createSession({ id: `seg${i}`, model: 'm', lastActive: started + 60 });
          s.startedAt = started;
          setUsage(s, { input_tokens: 100, output_tokens: 10, api_call_count: 1, estimated_cost_usd: 0.01 });
          if (i > 0) s.extra.parent_session_id = `seg${i - 1}`;
          if (i < 9) s.extra.end_reason = i === 0 ? 'branched' : 'compression';
        }
      },
    });
    const c = await h.client();
    const ids = (report: Report) => report.sessions.map((s) => s.sessionId).sort();
    // seg9 back to seg2 is as far as it reads; seg1 is one more segment of the same conversation
    const all = await c.request('sessions.usage', { key: 'agent:hermes:direct:seg9', range: 'all' }) as Report;
    expect(ids(all)).toEqual(['seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8', 'seg9']);
    expect(all.cacheStatus).toEqual({ status: 'partial' });
    expect(all.partial).toMatchObject({ reason: 'chain-limit', message: expect.stringContaining('8') });
    // A range seg1 started before loses nothing to the cut: whole
    const eight = await c.request('sessions.usage', { key: 'agent:hermes:direct:seg9', ...nerveRequest(8, seededAt), agentScope: undefined }) as Report;
    expect(ids(eight)).toHaveLength(8);
    expect(eight.cacheStatus).toEqual({ status: 'fresh' });
    expect(eight.partial).toBeUndefined();
    // A range that holds seg1 is short
    const nine = await c.request('sessions.usage', { key: 'agent:hermes:direct:seg9', ...nerveRequest(9, seededAt), agentScope: undefined }) as Report;
    expect(nine.cacheStatus).toEqual({ status: 'partial' });
    // A chain that ends at the bound (seg8 back to seg1; seg0 is the fork's source) is whole
    const ends = await c.request('sessions.usage', { key: 'agent:hermes:direct:seg8', range: 'all' }) as Report;
    expect(ids(ends)).toEqual(['seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8']);
    expect(ends.cacheStatus).toEqual({ status: 'fresh' });
  });

  it('answers a key with its conversation: the current session and the compression segments before it', async () => {
    h = await startHarness({
      seed: (fake) => {
        // The rotated chain of usage-sessions-list-children.json: root (ended by compression), a segment with no calls, the tip
        const rows = new Map(capturedSessions('usage-sessions-list-children.json').map((r) => [r.id, r]));
        const now = nowSec();
        for (const id of ['run_e9476d7e2b5e4f1e93e4df121a12461e', '20261209_213725_9f63d6', '20261209_213725_8807bd', 'hsr0-seed-main', 'hsr0-seed-fork']) {
          seedCapturedSession(fake, rows.get(id)!, { started_at: now - 3_600, last_active: now - 60 });
        }
      },
    });
    const c = await h.client();
    const tip = await c.request('sessions.usage', { key: 'agent:hermes:direct:20261209_213725_8807bd', range: 'all' }) as Report;
    expect(tip.totals).toMatchObject({ input: 37_449 + 0 + 7_906, output: 63 + 81, missingCostEntries: 5 + 3 });
    expect(tip.sessions.map((s) => s.sessionId)).toEqual(expect.arrayContaining(['20261209_213725_8807bd', '20261209_213725_9f63d6', 'run_e9476d7e2b5e4f1e93e4df121a12461e']));
    // A fork's parent ended `branched`: another conversation, not counted with it
    const fork = await c.request('sessions.usage', { key: 'agent:hermes:direct:hsr0-seed-fork' }) as Report;
    expect(fork.sessions.map((s) => s.sessionId)).toEqual(['hsr0-seed-fork']);
    // A conversation Hermes does not have, and the main one before its first send, are empty
    expect(await c.request('sessions.usage', { key: 'agent:hermes:direct:nothing_here' })).toMatchObject({ sessions: [], aggregates: { sessionCount: 0 } });
    expect(await c.request('sessions.usage', { key: 'agent:hermes:main' })).toMatchObject({ sessions: [] });
    expect(listReads(h.fake)).toHaveLength(0);
  });

  it('has nothing for another agent, and refuses what it cannot answer instead of ignoring it', async () => {
    h = await startHarness({ seed: seedFleet });
    const c = await h.client();
    expect(await c.request('sessions.usage', { agentId: 'main' })).toMatchObject({ sessions: [], totals: { totalTokens: 0 }, aggregates: { byProvider: [] } });
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ agentScope: 'all', key: 'agent:hermes:main' }, /agentScope=all cannot be combined/],
      [{ agentScope: 'mine' }, /agentScope must be all/],
      [{ query: 'model:x' }, /query is not supported by the Hermes sidecar/],
      [{ selectedDays: ['2026-12-01'] }, /selectedDays is not supported/],
      [{ sort: 'cost' }, /sort is not supported/],
      [{ creatorKey: 'someone' }, /creatorKey is not supported/],
      [{ surprise: 1 }, /unexpected property surprise/],
      [{ startDate: '2026-12-01' }, /startDate and endDate must be provided together/],
      [{ limit: 0 }, /limit must be at least 1/],
      [{ groupBy: 'everything' }, /groupBy must be/],
      [{ key: 'not a key' }, /key is not a valid session key/],
    ];
    for (const [params, message] of refused) {
      await expect(c.request('sessions.usage', params), JSON.stringify(params)).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
    }
    // Accepted and harmless
    await expect(c.request('sessions.usage', { groupBy: 'family', includeHistorical: true, includeContextWeight: false })).resolves.toMatchObject({ cacheStatus: { status: 'fresh' } });
  });

  it('reports a Hermes failure as an error, never as an empty report, and does not keep it', async () => {
    h = await startHarness({ seed: seedFleet });
    const c = await h.client();
    h.fake.failNext('GET', '/api/sessions', 503, { code: 'session_db_unavailable' });
    // Not an unknown method, which Nerve would answer with its transcript scan (server/lib/gateway-usage.ts)
    await expect(c.request('sessions.usage', nerveRequest(30))).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.not.stringMatching(/unknown method|not implemented/) });
    const report = await c.request('sessions.usage', nerveRequest(30)) as Report;
    expect(report.aggregates.sessionCount).toBe(6);
  });
});

describe('the session list read', () => {
  it('reads on past a full window that Hermes says has no more: its has_more counts unpinned rows only', async () => {
    const template = capturedSessions('usage-sessions-list.json')[0];
    const now = nowSec();
    // 201 sessions active today; one of the newest 200 is pinned, so Hermes' window holds 199 unpinned rows
    const rows = Array.from({ length: 201 }, (_, i) => ({ ...template, id: `w${i}`, pinned: i === 5, started_at: now - 600, last_active: now - i }));
    const offsets: number[] = [];
    const list = async ({ limit, offset }: { limit: number; offset: number }) => {
      offsets.push(offset);
      return { sessions: rows.slice(offset, offset + limit), hasMore: false };
    };
    const listing = await readListing({ hermes: { sessions: { list } } } as unknown as SidecarContext, (now - DAY) * 1000, 10_000);
    expect(offsets).toEqual([0, 200]);
    expect(listing.records).toHaveLength(201);
    expect(listing.truncated).toBe(false);
  });
});

describe('sessions.usage.logs', () => {
  type Logs = { logs: Array<{ timestamp: number; role: string; content: string; tokens?: number; cost?: number }> };

  it('gives the newest transcript entries of a conversation, oldest first, in ms, with no tokens or cost', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'logs_session' });
        fake.store.seedTurn(s.id, 'first question', 'first answer');
        fake.store.appendRow(s.id, { role: 'user', content: 'run it' });
        fake.store.appendRow(s.id, { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'terminal', arguments: '{}' } }], finish_reason: 'tool_calls' });
        fake.store.appendRow(s.id, { role: 'tool', content: '{"output": "ok"}', tool_call_id: 'call_1', tool_name: 'terminal' });
        fake.store.appendRow(s.id, { role: 'assistant', content: 'done', finish_reason: 'stop' });
      },
    });
    const c = await h.client();
    const all = await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:logs_session' }) as Logs;
    expect(all.logs.map((l) => [l.role, l.content])).toEqual([
      ['user', 'first question'],
      ['assistant', 'first answer'],
      ['user', 'run it'],
      ['assistant', '[Tool: terminal]'],
      ['tool', '[Tool: terminal]\n[Tool Result]\n{"output": "ok"}'],
      ['assistant', 'done'],
    ]);
    const rows = h.fake.store.rowsOf('logs_session').filter((r) => r.role !== 'session_meta');
    expect(all.logs.map((l) => l.timestamp)).toEqual(rows.map((r) => Math.round(r.timestamp * 1000)));
    expect(all.logs.every((l) => l.tokens === undefined && l.cost === undefined)).toBe(true);
    const last2 = await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:logs_session', limit: 2 }) as Logs;
    expect(last2.logs.map((l) => l.content)).toEqual(['[Tool: terminal]\n[Tool Result]\n{"output": "ok"}', 'done']);
  });

  it('pages through Hermes for up to 1000 entries, and keeps the answer\'s text bounded', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'long_session' });
        for (let i = 0; i < 700; i++) {
          fake.store.appendRow(s.id, { role: 'user', content: `${i}:${'x'.repeat(1_995)}` });
          fake.store.appendRow(s.id, { role: 'session_meta' });
        }
      },
    });
    const c = await h.client();
    const read = await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:long_session', limit: 5_000 }) as Logs;
    // 700 entries in 1400 rows: three pages of Hermes' 500
    expect(read.logs).toHaveLength(700);
    expect(read.logs[699].content.startsWith('699:')).toBe(true);
    const text = read.logs.reduce((n, l) => n + l.content.length, 0);
    expect(text).toBeLessThanOrEqual(1_000_000 + 700);
    // The newest keep their text, the oldest past the budget keep their time and role
    expect(read.logs[0].content).toBe('…');
    expect(h.fake.requests.filter((r) => r.path === '/api/sessions/long_session/messages')).toHaveLength(3);
  });

  it('reads past rows that are not entries until it has the entries asked for', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'meta_heavy' });
        for (let i = 0; i < 60; i++) {
          fake.store.appendRow(s.id, { role: 'user', content: `entry ${i}` });
          for (let j = 0; j < 9; j++) fake.store.appendRow(s.id, { role: 'session_meta' });
        }
      },
    });
    const c = await h.client();
    const read = await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:meta_heavy', limit: 50 }) as Logs;
    // Exactly what was asked: a shorter answer would read to Nerve as the whole transcript
    expect(read.logs).toHaveLength(50);
    expect(read.logs[0].content).toBe('entry 10');
    expect(read.logs[49].content).toBe('entry 59');
  });

  it('fails rather than answer short when the entries asked for lie past what it reads', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'mostly_meta' });
        for (let i = 0; i < 60; i++) {
          fake.store.appendRow(s.id, { role: 'user', content: `entry ${i}` });
          for (let j = 0; j < 60; j++) fake.store.appendRow(s.id, { role: 'session_meta' });
        }
      },
    });
    const c = await h.client();
    // Nerve's Desk counts a session it cannot read as no data, never as quiet (server/lib/attention-activity.ts)
    await expect(c.request('sessions.usage.logs', { key: 'agent:hermes:direct:mostly_meta', limit: 50 }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('50') });
    // Reads stay bounded: 1000 rows for 50 entries
    const read = h.fake.requests.filter((r) => r.path === '/api/sessions/mostly_meta/messages');
    expect(read.reduce((n, r) => n + Number(r.query.limit), 0)).toBeLessThanOrEqual(1_000);
    // Fewer entries asked for than the rows read hold: answered
    expect(await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:mostly_meta', limit: 10 })).toMatchObject({ logs: expect.arrayContaining([{ timestamp: expect.any(Number), role: 'user', content: 'entry 59' }]) });
  });

  it('is empty when Hermes deletes the conversation between pages, never the part read before', async () => {
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'deleted_mid_read' });
        for (let i = 0; i < 700; i++) fake.store.appendRow(s.id, { role: 'user', content: `entry ${i}` });
      },
    });
    const c = await h.client();
    // The first page is built at once and sent late; the conversation is deleted while it is on its way
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 150, { mode: 'after' });
    const pending = c.request('sessions.usage.logs', { key: 'agent:hermes:direct:deleted_mid_read', limit: 1_000 });
    const pages = () => h.fake.requests.filter((r) => r.path === '/api/sessions/deleted_mid_read/messages');
    for (let i = 0; i < 100 && pages().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pages()).toHaveLength(1);
    h.fake.store.deleteSession('deleted_mid_read');
    expect(await pending).toEqual({ logs: [] });
    expect(pages()).toHaveLength(2);
  });

  it('is empty for a conversation with no Hermes session or one Hermes deleted, and refuses a bad key', async () => {
    h = await startHarness({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'to_delete' }).id, 'q', 'a') });
    const c = await h.client();
    expect(await c.request('sessions.usage.logs', { key: 'agent:hermes:main' })).toEqual({ logs: [] });
    expect(await c.request('sessions.usage.logs', { key: 'agent:other:main' })).toEqual({ logs: [] });
    expect(await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:to_delete' })).toMatchObject({ logs: [{ role: 'user' }, { role: 'assistant' }] });
    h.fake.store.deleteSession('to_delete');
    expect(await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:to_delete' })).toEqual({ logs: [] });
    await expect(c.request('sessions.usage.logs', {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'key is required' });
    await expect(c.request('sessions.usage.logs', { key: 'agent:hermes:main', limit: 'all' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('drops hidden rows and scrubs secrets from clarify tool results in sessions.usage.logs', async () => {
    const secret = FAKE_API_KEY;
    h = await startHarness({
      seed: (fake) => {
        const s = fake.store.createSession({ id: 'log_scrub' });
        fake.store.appendRow(s.id, { role: 'user', content: 'hi', timestamp: 1_700_000_000 });
        fake.store.appendRow(s.id, { role: 'assistant', content: 'hidden internal', display_kind: 'hidden', timestamp: 1_700_000_001 });
        fake.store.appendRow(s.id, {
          role: 'tool',
          tool_name: 'clarify',
          content: JSON.stringify({ status: 'answered', user_response: `my key is ${secret}` }),
          timestamp: 1_700_000_002,
        });
      },
    });
    const c = await h.client();
    const res = await c.request('sessions.usage.logs', { key: 'agent:hermes:direct:log_scrub' }) as {
      logs: Array<{ role: string; content: string }>;
    };
    expect(res.logs.map((entry) => entry.role)).toEqual(['user', 'tool']);
    expect(JSON.stringify(res.logs)).not.toContain('hidden internal');
    expect(JSON.stringify(res.logs)).not.toContain(secret);
  });
});

describe('usage.status', () => {
  it('reports no providers: Hermes has no plan limits', async () => {
    h = await startHarness();
    const c = await h.client();
    const before = h.fake.requests.length;
    const status = await c.request('usage.status');
    // Read with Nerve's own code (server/lib/gateway-usage.ts): no plan and no quota window, so the
    // panel has no limits section and bills every model per token
    const providers = parseUsageStatus(status);
    expect(providers).toEqual([]);
    expect(planProviderIds(providers).size).toBe(0);
    expect(findProviderWindows(providers, ['anthropic', 'claude-cli', 'openai', 'openai-codex', 'codex'])).toBeNull();
    // Nothing to ask Hermes
    expect(h.fake.requests).toHaveLength(before);
  });
});
