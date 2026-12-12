/**
 * Usage (HS-06), the pure part: reading Hermes' usage columns, the days a request covers, the
 * report built from session rows, and log entries built from transcript rows. Rows come from
 * captures of Hermes v1.0.0 (test/fixtures/hs-06-*.json).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HermesMessageRow, HermesSession } from '../../src/hermes/types.js';
import { epochMs, readSessionUsage } from '../../src/hermes/usage.js';
import {
  buildUsageReport,
  calendarOf,
  clip,
  dayOf,
  dayStart,
  logEntryOf,
  recordOf,
  windowOf,
  type UsageRecord,
} from '../../src/methods/usageReport.js';
import { capturedSessions } from '../fake-hermes/usage.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const asSession = (row: unknown) => row as HermesSession;

describe('readSessionUsage', () => {
  it('reads every column of a captured session row', () => {
    const [row] = capturedSessions('hs-06-session-get.json');
    expect(readSessionUsage(asSession(row))).toEqual({
      input: 744, output: 138, cacheRead: 67_200, cacheWrite: 0, reasoning: 0,
      totalTokens: 744 + 138 + 67_200, apiCalls: 6, messages: 13, toolCalls: 3,
      // estimated_cost_usd 0.0 with model calls: Hermes has no price, so unknown
      cost: null,
    });
  });

  it('takes a positive estimate, else a reported actual cost, else unknown; a session with no calls costs 0', () => {
    const base = { id: 's', input_tokens: 100, output_tokens: 10, api_call_count: 1 };
    expect(readSessionUsage(asSession({ ...base, estimated_cost_usd: 0.0123, actual_cost_usd: null })).cost).toBe(0.0123);
    expect(readSessionUsage(asSession({ ...base, estimated_cost_usd: 0, actual_cost_usd: 0.02 })).cost).toBe(0.02);
    expect(readSessionUsage(asSession({ ...base, estimated_cost_usd: 0, actual_cost_usd: null })).cost).toBeNull();
    expect(readSessionUsage(asSession({ ...base, estimated_cost_usd: null })).cost).toBeNull();
    // A compression segment with no calls of its own (hs-06-sessions-list-children.json)
    expect(readSessionUsage(asSession({ id: 's', input_tokens: 0, output_tokens: 0, api_call_count: 0, estimated_cost_usd: null })).cost).toBe(0);
  });

  it('treats anything that is not a finite non-negative number as missing', () => {
    const usage = readSessionUsage(asSession({
      id: 's', input_tokens: -5, output_tokens: '7', cache_read_tokens: Number.NaN, cache_write_tokens: 1e300,
      api_call_count: 2.7, estimated_cost_usd: -1, actual_cost_usd: Number.POSITIVE_INFINITY,
    }));
    expect(usage).toMatchObject({ input: 0, output: 0, cacheRead: 0, apiCalls: 2, cost: null });
    expect(usage.cacheWrite).toBe(2 ** 43);
  });

  it('reads epoch seconds as ms, refusing what is not a time', () => {
    expect(epochMs(1796851797.3034852)).toBe(1_796_851_797_303);
    for (const bad of [null, 0, -1, '1796851797', Number.NaN, 1e12]) expect(epochMs(bad)).toBeNull();
  });
});

describe('calendarOf and windowOf', () => {
  const now = Date.UTC(2026, 11, 10, 1, 30); // 2026-12-10 01:30 UTC, 04:30 in Istanbul

  it('reads Nerve\'s own request: specific dates in an IANA zone, both days whole', () => {
    const params = { agentScope: 'all', startDate: '2026-11-11', endDate: '2026-12-10', mode: 'specific', timeZone: 'Europe/Istanbul' };
    const window = windowOf(params, calendarOf(params), now);
    expect(window).toEqual({
      startDate: '2026-11-11', endDate: '2026-12-10',
      startMs: Date.UTC(2026, 10, 10, 21), endMs: Date.UTC(2026, 11, 10, 21) - 1,
    });
  });

  it('defaults to UTC and the last 30 days, and reads `range`', () => {
    expect(windowOf({}, calendarOf({}), now)).toMatchObject({ startDate: '2026-11-11', endDate: '2026-12-10', startMs: Date.UTC(2026, 10, 11) });
    expect(windowOf({ range: '7d' }, calendarOf({}), now)).toMatchObject({ startDate: '2026-12-04', endDate: '2026-12-10' });
    expect(windowOf({ range: 'all' }, calendarOf({}), now)).toMatchObject({ startMs: 0, endMs: Date.UTC(2026, 11, 11) - 1 });
    // A zone is only read in `specific` mode, as OpenClaw does
    expect(calendarOf({ timeZone: 'Asia/Tokyo' })).toEqual({ kind: 'offset', minutes: 0 });
  });

  it('takes a UTC offset when the zone is unknown, and the host zone for `gateway`', () => {
    expect(calendarOf({ mode: 'specific', timeZone: 'Mars/Olympus', utcOffset: 'UTC+3' })).toEqual({ kind: 'offset', minutes: 180 });
    expect(calendarOf({ mode: 'specific', utcOffset: 'UTC-9:30' })).toEqual({ kind: 'offset', minutes: -570 });
    expect(calendarOf({ mode: 'gateway' })).toMatchObject({ kind: expect.stringMatching(/^(zone|offset)$/) });
  });

  it('finds midnight across clock changes, and the first instant of a day that skips it', () => {
    const berlin = { kind: 'zone', timeZone: 'Europe/Berlin' } as const;
    // Spring forward at 02:00 on 2026-03-29, back at 03:00 on 2026-10-25
    expect(dayStart({ year: 2026, month: 3, day: 29 }, berlin)).toBe(Date.UTC(2026, 2, 28, 23));
    expect(dayStart({ year: 2026, month: 3, day: 30 }, berlin)).toBe(Date.UTC(2026, 2, 29, 22));
    expect(dayStart({ year: 2026, month: 10, day: 25 }, berlin)).toBe(Date.UTC(2026, 9, 24, 22));
    expect(dayStart({ year: 2026, month: 10, day: 26 }, berlin)).toBe(Date.UTC(2026, 9, 25, 23));
    // Santiago skips from 00:00 to 01:00 on 2026-09-06: that day starts at 01:00 local (04:00 UTC)
    const santiago = { kind: 'zone', timeZone: 'America/Santiago' } as const;
    const start = dayStart({ year: 2026, month: 9, day: 6 }, santiago);
    expect(dayOf(start, santiago)).toBe('2026-09-06');
    expect(dayOf(start - 1, santiago)).toBe('2026-09-05');
  });

  it('refuses what OpenClaw refuses, naming the field', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ startDate: '2026-12-01' }, /startDate and endDate must be provided together/],
      [{ startDate: '2026-02-30', endDate: '2026-03-01' }, /invalid startDate/],
      [{ startDate: '2026-12-01', endDate: '12/02/2026' }, /invalid endDate/],
      [{ startDate: '2026-12-02', endDate: '2026-12-01' }, /startDate must not be after endDate/],
      [{ startDate: '1900-01-01', endDate: '2026-12-01' }, /36600 days at most/],
      [{ range: '2w' }, /range must be/],
      [{ range: 'constructor' }, /range must be/],
    ];
    for (const [params, message] of cases) expect(() => windowOf(params, calendarOf(params), now)).toThrow(message);
    expect(() => calendarOf({ mode: 'local' })).toThrow(/mode must be/);
    expect(() => calendarOf({ mode: 'specific', timeZone: 'Mars/Olympus' })).toThrow(/invalid timeZone/);
    expect(() => calendarOf({ mode: 'specific', utcOffset: 'UTC+15' })).toThrow(/invalid utcOffset/);
    expect(() => calendarOf({ mode: 'specific', timeZone: 'x'.repeat(65) })).toThrow(/timeZone must be a short string/);
  });
});

function records(file: string): UsageRecord[] {
  return capturedSessions(file).map((row) => recordOf(asSession(row))).filter((r): r is UsageRecord => r !== null);
}

const ALL = { startMs: 0, endMs: Number.MAX_SAFE_INTEGER, startDate: '1970-01-01', endDate: '2026-12-31' };
const options = { agentId: 'hermes', keyFor: (r: UsageRecord) => `agent:hermes:direct:${r.id}`, limit: 50, offset: 0, now: 1 };

describe('buildUsageReport', () => {
  it('totals captured rows by model, with Hermes\' unknown cost as entries with no price', () => {
    const rows = records('hs-06-sessions-list.json');
    const report = buildUsageReport(rows, ALL, options) as {
      totals: Record<string, number>;
      aggregates: { sessionCount: number; messages: Record<string, number>; byProvider: Array<{ provider: string; count: number; totals: Record<string, number> }>; byChannel: Array<{ channel: string }> };
      cacheStatus: { status: string };
    };
    const input = 11_505 + 83 + 9_925 + 10_440 + 9_886;
    const output = 775 + 11 + 91 + 38 + 65;
    const cacheRead = 180_096 + 11_136 + 13_440 + 768 + 13_440;
    const calls = 16 + 1 + 2 + 1 + 2;
    expect(report.totals).toEqual({
      input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead,
      totalCost: 0, missingCostEntries: calls,
    });
    expect(report.aggregates.byProvider).toEqual([{ provider: 'hermes', count: calls, totals: report.totals }]);
    expect(report.aggregates.byChannel.map((c) => c.channel).sort()).toEqual(['api_server', 'cron']);
    expect(report.aggregates.sessionCount).toBe(5);
    expect(report.aggregates.messages).toEqual({ total: 40 + 2 + 5 + 2 + 5, toolCalls: 10 + 0 + 1 + 0 + 1 });
    // No error count: Hermes keeps none, and an absent count reads as none
    expect(report.aggregates.messages).not.toHaveProperty('errors');
    expect(report.cacheStatus).toEqual({ status: 'fresh' });
  });

  it('keeps known and unknown cost apart in one row, whatever model each session recorded', () => {
    const at = (id: string, model: string, cost: number, calls: number) => recordOf(asSession({
      id, model, source: 'api_server', started_at: 1_796_000_000, last_active: 1_796_000_100,
      input_tokens: 1_000 * calls, output_tokens: 100 * calls, api_call_count: calls, estimated_cost_usd: cost, actual_cost_usd: null,
    }))!;
    const report = buildUsageReport([at('a', 'glm-5.3', 0, 3), at('b', 'claude-x', 0.25, 2), at('c', 'claude-x', 0.5, 1)], ALL, options) as {
      totals: { totalCost: number; missingCostEntries: number };
      aggregates: { byProvider: Array<{ provider: string; count: number; totals: { totalCost: number; missingCostEntries: number } }> };
    };
    expect(report.aggregates.byProvider.map((p) => [p.provider, p.count, p.totals.totalCost, p.totals.missingCostEntries])).toEqual([
      ['hermes', 6, 0.75, 3],
    ]);
    expect(report.totals).toMatchObject({ totalCost: 0.75, missingCostEntries: 3 });
  });

  it('counts each compression segment, fork and run once, by its own totals', () => {
    const rows = records('hs-06-sessions-list-children.json');
    const report = buildUsageReport(rows, ALL, options) as { totals: { input: number }; sessions: Array<{ sessionId: string; usage: { input: number } }>; aggregates: { sessionCount: number } };
    const sum = capturedSessions('hs-06-sessions-list-children.json').reduce((n, row) => n + (row.input_tokens ?? 0), 0);
    expect(report.totals.input).toBe(sum);
    // The rotated chain: the root, a segment with no calls, and the tip, each with its own totals
    const byId = new Map(report.sessions.map((s) => [s.sessionId, s.usage.input]));
    expect(byId.get('run_e9476d7e2b5e4f1e93e4df121a12461e')).toBe(37_449);
    expect(byId.get('20261209_213725_8807bd')).toBe(7_906);
    // Rows with messages but no calls (a fork made before any turn of its own) count as sessions
    expect(report.aggregates.sessionCount).toBe(rows.length);
  });

  it('needs children in the list: without them Hermes shows a rotated conversation\'s tip with the root\'s totals', () => {
    // Captured from the same Hermes moments apart (hs-06-sessions-list-rotated.json, default list)
    const projected = capturedSessions('hs-06-sessions-list-rotated.json').find((r) => r.id === '20261209_213725_8807bd')!;
    const root = capturedSessions('hs-06-sessions-list-children.json').find((r) => r.id === 'run_e9476d7e2b5e4f1e93e4df121a12461e')!;
    const tip = capturedSessions('hs-06-sessions-list-children.json').find((r) => r.id === '20261209_213725_8807bd')!;
    expect(projected.input_tokens).toBe(root.input_tokens);
    expect(projected.started_at).toBe(root.started_at);
    expect(tip.input_tokens).not.toBe(root.input_tokens);
    expect(tip.parent_session_id).toBe('20261209_213725_9f63d6');
  });

  it('has no per-run model to go by: a captured run reports the virtual model and an empty runtime', () => {
    const capture = JSON.parse(readFileSync(path.join(FIXTURES, 'hs-06-run-status.json'), 'utf8')) as { response: { body: { model: string; runtime: Record<string, string> } } };
    expect(capture.response.body.model).toBe('hermes-agent');
    expect(capture.response.body.runtime).toMatchObject({ provider: '', model: '' });
  });

  it('counts a session on the day it started, as Hermes\' own dashboard does', () => {
    const rows = records('hs-06-sessions-list.json');
    const day = Date.UTC(2026, 11, 9);
    // hsr0-seed-runs started 2026-12-09 21:28 UTC and was last active 21:42; the rest started later
    const before = buildUsageReport(rows, { startMs: day, endMs: 1_796_851_699_000, startDate: '2026-12-09', endDate: '2026-12-09' }, options) as { aggregates: { sessionCount: number } };
    expect(before.aggregates.sessionCount).toBe(0);
    const covering = buildUsageReport(rows, { startMs: day, endMs: 1_796_851_699_500, startDate: '2026-12-09', endDate: '2026-12-09' }, options) as { sessions: Array<{ sessionId: string }> };
    expect(covering.sessions.map((s) => s.sessionId)).toEqual(['hsr0-seed-runs']);
  });

  it('lists session rows newest activity first, paged, under their keys', () => {
    const rows = records('hs-06-sessions-list.json');
    const page = buildUsageReport(rows, ALL, { ...options, limit: 2, offset: 1 }) as { sessions: Array<Record<string, unknown>> };
    expect(page.sessions).toHaveLength(2);
    expect(page.sessions[0]).toMatchObject({
      key: 'agent:hermes:direct:local-2b4ff940875b7daad9b25e8558c334409a99743a14161ab48a141223b901184a',
      sessionId: 'local-2b4ff940875b7daad9b25e8558c334409a99743a14161ab48a141223b901184a',
      channel: 'cron', agentId: 'hermes',
      usage: { input: 83, output: 11, cacheRead: 11_136, missingCostEntries: 1, messageCounts: { total: 2, toolCalls: 0 } },
    });
  });

  it('says when the totals may be short', () => {
    const report = buildUsageReport([], ALL, { ...options, partial: { reason: 'session-limit', message: 'short' } });
    expect(report).toMatchObject({ cacheStatus: { status: 'partial' }, partial: { reason: 'session-limit' }, aggregates: { byProvider: [], byAgent: [] } });
  });

  it('leaves out rows with no id or no start time', () => {
    expect(recordOf(asSession({ id: '', started_at: 1 }))).toBeNull();
    expect(recordOf(asSession({ id: 'x'.repeat(513), started_at: 1_796_000_000 }))).toBeNull();
    expect(recordOf(asSession({ id: 'no-start', started_at: null }))).toBeNull();
    expect(recordOf(asSession({ id: 'ok', started_at: 1_796_000_000, last_active: 1_700_000_000 }))).toMatchObject({ lastActiveMs: 1_796_000_000_000 });
  });
});

describe('logEntryOf', () => {
  const capture = JSON.parse(readFileSync(path.join(FIXTURES, 'hs-06-messages.json'), 'utf8')) as { response: { body: { data: HermesMessageRow[] } } };
  const rows = capture.response.body.data;

  it('writes captured rows the way OpenClaw writes its logs, with no tokens or cost', () => {
    expect(rows.map((row) => logEntryOf(row))).toEqual([
      { timestamp: 1_796_851_797_426, role: 'user', content: 'Use the terminal tool to run `echo page-1`, then reply \'done 1\'.' },
      { timestamp: 1_796_851_800_314, role: 'assistant', content: '[Tool: terminal]' },
      { timestamp: 1_796_851_800_917, role: 'tool', content: '[Tool: terminal]\n[Tool Result]\n{"output": "page-1", "exit_code": 0, "error": null}' },
      { timestamp: 1_796_851_801_935, role: 'assistant', content: 'done 1' },
    ]);
    // Every captured row has token_count: null
    expect(rows.every((row) => row.token_count === null)).toBe(true);
  });

  it('leaves out other roles, and rows with no text or time', () => {
    const row = (fields: Partial<HermesMessageRow>) => ({ id: 1, role: 'assistant', timestamp: 1_796_000_000, ...fields }) as HermesMessageRow;
    expect(logEntryOf(row({ role: 'session_meta', content: 'x' }))).toBeNull();
    expect(logEntryOf(row({ content: '   ' }))).toBeNull();
    expect(logEntryOf(row({ content: 'x', timestamp: null }))).toBeNull();
    expect(logEntryOf(row({ content: [{ type: 'text', text: 'part one' }, 'part two'] }))).toMatchObject({ content: 'part one\npart two' });
  });

  it('cuts long text at 2000 characters, never inside a surrogate pair', () => {
    const long = logEntryOf({ id: 1, role: 'user', timestamp: 1_796_000_000, content: 'a'.repeat(1_999) + '🚀'.repeat(50) } as HermesMessageRow)!;
    expect(long.content).toBe(`${'a'.repeat(1_999)}…`);
    expect(clip('abc', 3)).toBe('abc');
    expect(clip('abcd', 0)).toBe('…');
  });
});
