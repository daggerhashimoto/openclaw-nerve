/** Tests for the Today digest's day summary service. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DAY_SUMMARY_MAX_WORDS,
  DAY_SUMMARY_MIN_INTERVAL_MS,
  buildDayPrompt,
  clipSentences,
  createDaySummary,
  fingerprintFacts,
  type DayFacts,
} from './attention-day-summary.js';
import type { RpcCall } from './attention-summaries.js';

function facts(overrides: Partial<DayFacts> = {}): DayFacts {
  return {
    day: '2026-11-28',
    counts: { sessions: 3, done: 2, merged: 1, cronOk: 4, cronFailed: 0 },
    done: ['14:56 PR #458 merged (Render flow cards)', '13:05 Task done: Write the brief'],
    chats: ['Linus, cli', 'Kim, telegram, needs reply (Review)'],
    missing: [],
    ...overrides,
  };
}

interface Run {
  params: Record<string, unknown>;
  options?: unknown;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

function fakeGateway() {
  const runs: Run[] = [];
  const rpc = vi.fn<RpcCall>((method, params, _timeoutMs, options) => {
    if (method !== 'agent') return Promise.reject(new Error(`unexpected ${method}`));
    return new Promise((resolve, reject) => { runs.push({ params, options, resolve, reject }); });
  });
  return { rpc, runs };
}

const ok = (text: string) => ({ status: 'ok', result: { payloads: [{ text }] } });

describe('buildDayPrompt', () => {
  it('leads with what waits and what fails, states no counts, and forbids guessing', () => {
    const prompt = buildDayPrompt(facts({
      missing: ['cron runs'],
      waiting: ['Kim asks: Should I post the release notes?'],
      failing: ['Cron Morning brief is failing: model timeout'],
    }));
    expect(prompt).toContain('Write at most two short plain sentences, 45 words at most in all.');
    expect(prompt).toContain('First what waits on the operator (name who asks what) and what is failing; what got done comes last');
    expect(prompt.indexOf('Waiting on the operator:')).toBeLessThan(prompt.indexOf('Failing now:'));
    expect(prompt.indexOf('Failing now:')).toBeLessThan(prompt.indexOf('Done today, newest first:'));
    expect(prompt).toContain('Do not state counts or totals');
    expect(prompt).toContain('do not say anything is open or waiting unless the facts show it');
    expect(prompt).toContain('Do not add names, numbers or events that are not listed');
    expect(prompt).toContain('No markdown');
    // The counts ride along in the facts for the cache, but the prompt does not carry them.
    expect(prompt).not.toContain('3 sessions active');
    expect(prompt).not.toContain('cron runs ok');
    expect(prompt).toContain('do not mention cron jobs that ran fine or that recovered');
    expect(prompt).toContain('Waiting on the operator:\nKim asks: Should I post the release notes?');
    expect(prompt).toContain('Failing now:\nCron Morning brief is failing: model timeout');
    expect(prompt).toContain('14:56 PR #458 merged (Render flow cards)');
    expect(prompt).toContain('Kim, telegram, needs reply (Review)');
    expect(prompt).toContain('Not read: cron runs.');
  });

  it('says nothing waits or fails when the facts have none, as older pages send them', () => {
    const prompt = buildDayPrompt(facts());
    expect(prompt).toContain('Waiting on the operator:\n(nothing)');
    expect(prompt).toContain('Failing now:\n(nothing)');
  });
});

describe('fingerprintFacts', () => {
  it('is stable for the same facts and changes with any line', () => {
    expect(fingerprintFacts(facts())).toBe(fingerprintFacts(facts()));
    expect(fingerprintFacts(facts({ done: ['13:05 Task done: Write the brief'] }))).not.toBe(fingerprintFacts(facts()));
    expect(fingerprintFacts(facts({ waiting: ['Kim asks: Go?'] }))).not.toBe(fingerprintFacts(facts()));
  });
});

describe('clipSentences', () => {
  it('cuts cleanly after the second finished sentence', () => {
    expect(clipSentences('Kim asks about the park. Location-watch is failing. Two PRs merged.'))
      .toBe('Kim asks about the park. Location-watch is failing.');
    expect(clipSentences('Is the deploy safe? Linus says yes! Then he shipped it.')).toBe('Is the deploy safe? Linus says yes!');
    // Closing quotes and brackets stay with their sentence.
    expect(clipSentences('Kim asked "ship it?" Then 3 tasks closed. Done.')).toBe('Kim asked "ship it?" Then 3 tasks closed.');
  });

  it('does not cut inside versions, abbreviations or refs, and leaves short text alone', () => {
    expect(clipSentences('Release v1.6.0 shipped, e.g. the facade. PR #460. merged too. Later work waits.'))
      .toBe('Release v1.6.0 shipped, e.g. the facade. PR #460. merged too.');
    expect(clipSentences('One sentence only')).toBe('One sentence only');
    expect(clipSentences('Two here. And  two.')).toBe('Two here. And two.');
  });
});

describe('createDaySummary', () => {
  let tmpDir: string;
  let clock: number;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'day-summary-'));
    clock = 1_000_000;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('answers pending, then the cached text for the same facts without another run', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, model: () => 'opencode-go/deepseek-v4.1-flash' });

    expect(await service.get(facts())).toEqual({ status: 'pending' });
    expect(await service.get(facts())).toEqual({ status: 'pending' });
    expect(runs).toHaveLength(1);
    runs[0].resolve(ok('**Summary:** One PR merged today. Kim waits on your review.'));
    await service.whenIdle();

    expect(await service.get(facts())).toEqual({ status: 'ready', text: 'One PR merged today. Kim waits on your review.', updatedAt: clock });
    expect(runs).toHaveLength(1);
  });

  it('keeps at most two sentences of what the model wrote, and serves older text cut too', async () => {
    const { rpc, runs } = fakeGateway();
    const filePath = path.join(tmpDir, 'day-summary.json');
    const service = createDaySummary({ rpc, filePath, now: () => clock });
    await service.get(facts());
    runs[0].resolve(ok('Kim waits on your review. Location-watch is failing. Two PRs merged.'));
    await service.whenIdle();
    expect(await service.get(facts())).toEqual({ status: 'ready', text: 'Kim waits on your review. Location-watch is failing.', updatedAt: clock });

    // A text stored long by an older build still reads as two sentences while a new one is written.
    await fs.writeFile(filePath, JSON.stringify({ version: 1, entries: { '2026-11-28': { fingerprint: 'old', text: 'One. Two. Three.', updatedAt: 5 } } }));
    const fresh = createDaySummary({ rpc, filePath, now: () => clock });
    expect(await fresh.get(facts())).toEqual({ status: 'pending', text: 'One. Two.', updatedAt: 5 });
  });

  it('sends a one-shot model run with the override and the final flag', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, model: () => 'opencode-go/deepseek-v4.1-flash' });
    await service.get(facts());
    expect(runs[0].params).toMatchObject({
      agentId: 'main',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      modelRun: true,
      promptMode: 'none',
    });
    expect(String(runs[0].params.sessionKey)).toMatch(/^agent:main:explicit:model-run-/);
    expect(String(runs[0].params.message)).toContain('Day: 2026-11-28');
    expect(runs[0].options).toEqual({ expectFinal: true });
    runs[0].resolve(ok('Done.'));
    await service.whenIdle();
  });

  it('leaves the model to the agent default when no override is set', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    await service.get(facts());
    expect(runs[0].params).not.toHaveProperty('provider');
    expect(runs[0].params).not.toHaveProperty('model');
    runs[0].resolve(ok('Done.'));
    await service.whenIdle();
  });

  it('keeps the last text for new facts inside the interval and writes again after it', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    await service.get(facts());
    runs[0].resolve(ok('First text.'));
    await service.whenIdle();

    const changed = facts({ counts: { ...facts().counts, sessions: 5 } });
    clock += DAY_SUMMARY_MIN_INTERVAL_MS - 1;
    expect(await service.get(changed)).toEqual({ status: 'ready', text: 'First text.', updatedAt: 1_000_000 });
    expect(runs).toHaveLength(1);

    clock += 1;
    expect(await service.get(changed)).toEqual({ status: 'pending', text: 'First text.', updatedAt: 1_000_000 });
    expect(runs).toHaveLength(2);
    runs[1].resolve(ok('Second text.'));
    await service.whenIdle();
    expect(await service.get(changed)).toMatchObject({ status: 'ready', text: 'Second text.' });
  });

  it('rewrites at once inside the interval when what got done, merged or failed changes', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    await service.get(facts());
    runs[0].resolve(ok('Two things done.'));
    await service.whenIdle();

    clock += 60_000;
    const fewer = facts({ counts: { ...facts().counts, done: 0 } });
    expect(await service.get(fewer)).toMatchObject({ status: 'pending', text: 'Two things done.' });
    expect(runs).toHaveLength(2);
    runs[1].resolve(ok('Nothing done yet.'));
    await service.whenIdle();
    expect(await service.get(fewer)).toMatchObject({ status: 'ready', text: 'Nothing done yet.' });

    clock += 60_000;
    const failed = facts({ counts: { ...facts().counts, done: 0, cronFailed: 1 } });
    expect((await service.get(failed)).status).toBe('pending');
    expect(runs).toHaveLength(3);
    runs[2].resolve(ok('One cron failed.'));
    await service.whenIdle();

    // A chat that starts waiting on the operator rewrites at once too.
    clock += 60_000;
    expect((await service.get({ ...failed, waiting: ['Kim asks: Should I post it?'] })).status).toBe('pending');
    expect(runs).toHaveLength(4);
    runs[3].resolve(ok('Kim asks whether to post it.'));
    await service.whenIdle();
  });

  it('answers error after a failed run and does not retry until the back-off ends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, retryMs: 5_000 });
    await service.get(facts());
    runs[0].reject(new Error('no model'));
    await service.whenIdle();

    expect(await service.get(facts())).toEqual({ status: 'error' });
    expect(runs).toHaveLength(1);
    clock += 5_000;
    expect(await service.get(facts())).toEqual({ status: 'pending' });
    expect(runs).toHaveLength(2);
    runs[1].resolve(ok('Back again.'));
    await service.whenIdle();
    warn.mockRestore();
  });

  it('reports error and stale while a rewrite for changed facts backs off after a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, retryMs: 5_000 });
    await service.get(facts());
    runs[0].resolve(ok('Two things done.'));
    await service.whenIdle();

    clock += 60_000;
    const failing = facts({ failing: ['Cron Location watch is failing: AccessDenied'] });
    await service.get(failing);
    runs[1].reject(new Error('no model'));
    await service.whenIdle();
    // Contradicted waiting/failing facts never hide under status=ready or serve outdated prose during backoff.
    expect(await service.get(failing)).toEqual({ status: 'error', stale: true });
    warn.mockRestore();
  });

  it('treats a run that returns no text as a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    await service.get(facts());
    runs[0].resolve(ok('   '));
    await service.whenIdle();
    expect(await service.get(facts())).toEqual({ status: 'error' });
    warn.mockRestore();
  });

  it('keeps one text per day and reads it back from disk', async () => {
    const filePath = path.join(tmpDir, 'attention', 'day-summary.json');
    const first = fakeGateway();
    const service = createDaySummary({ rpc: first.rpc, filePath, now: () => clock });
    await service.get(facts());
    first.runs[0].resolve(ok('Saved text.'));
    await service.whenIdle();

    const second = fakeGateway();
    const reloaded = createDaySummary({ rpc: second.rpc, filePath, now: () => clock });
    expect(await reloaded.get(facts())).toEqual({ status: 'ready', text: 'Saved text.', updatedAt: clock });
    // Another day has its own text.
    expect(await reloaded.get(facts({ day: '2026-11-29' }))).toEqual({ status: 'pending' });
    expect(second.runs).toHaveLength(1);
    second.runs[0].resolve(ok('Next day.'));
    await reloaded.whenIdle();
  });

  it('writes again a text cached for an older prompt, even when the facts are the same', async () => {
    const filePath = path.join(tmpDir, 'attention', 'day-summary.json');
    const old = facts();
    // The fingerprint the previous prompt wrote: the facts alone, without the prompt version.
    const counts = { ...old.counts };
    delete counts.cronOk;
    const fingerprint = createHash('sha256').update(JSON.stringify({ ...old, counts })).digest('hex').slice(0, 32);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify({ version: 1, entries: { [old.day]: { fingerprint, text: 'Five long lines.', updatedAt: clock } } }));

    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, filePath, now: () => clock });
    expect(await service.get(old)).toEqual({ status: 'pending', text: 'Five long lines.', updatedAt: clock });
    expect(runs).toHaveLength(1);
    runs[0].resolve(ok('Kim waits on your review.'));
    await service.whenIdle();
    expect(await service.get(old)).toMatchObject({ status: 'ready', text: 'Kim waits on your review.' });
  });
});

describe('Day Brief accuracy and persistence regressions', () => {
  let tmpDir: string;
  let clock: number;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'day-summary-reg-'));
    clock = Date.UTC(2026, 11, 7, 11, 7, 0);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('D-04a: does not serve contradicted waiting/failing prose while regenerating after waiting changes', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    const f1 = facts({
      day: '2026-12-07',
      waiting: ['Kim asks: Should I finish the competitor research doc?', 'Tuna asks: Which street label?'],
      failing: [],
    });
    await service.get(f1);
    runs[0].resolve(ok('Kim asks about the competitor research doc and Tuna needs a street label. PR #458 merged.'));
    await service.whenIdle();

    clock += 49 * 60_000;
    const f2 = facts({
      day: '2026-12-07',
      counts: { sessions: 3, done: 5, merged: 2, cronOk: 4, cronFailed: 0 },
      waiting: [],
      failing: [],
    });

    const duringStart = await service.get(f2);
    const duringRun = await service.get(f2);
    expect(duringStart.status).toBe('pending');
    expect(duringStart.text).toBeUndefined();
    expect(duringRun.status).toBe('pending');
    expect(duringRun.text).toBeUndefined();
    runs[1].resolve(ok('Five tasks landed today.'));
    await service.whenIdle();
  });

  it('D-04b: does not hide major staleness under status=ready or serve contradicted waiting prose during error backoff', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, retryMs: 5 * 60_000 });
    const f1 = facts({
      day: '2026-12-07',
      waiting: ['Kim asks: Should I finish the competitor research doc?'],
      failing: [],
    });
    await service.get(f1);
    runs[0].resolve(ok('Kim asks about the competitor research doc. PR #458 merged.'));
    await service.whenIdle();

    clock += 49 * 60_000;
    const f2 = facts({
      day: '2026-12-07',
      counts: { sessions: 3, done: 5, merged: 2, cronOk: 4, cronFailed: 0 },
      waiting: [],
      failing: [],
    });
    await service.get(f2);
    runs[1].reject(new Error('model rate limit'));
    await service.whenIdle();

    clock += 10_000;
    const duringBackoff = await service.get(f2);
    expect(duringBackoff.status).not.toBe('ready');
    expect(duringBackoff.text ?? '').not.toContain('Kim asks');
    warn.mockRestore();
  });

  it('D-15a: flags staleness or regenerates inside minIntervalMs when done titles or chats change', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, minIntervalMs: DAY_SUMMARY_MIN_INTERVAL_MS });
    const f1 = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['11:05 PR #540 merged (Tighten board copy)'],
      chats: ['Linus, cli'],
    });
    await service.get(f1);
    runs[0].resolve(ok('PR #540 merged. Linus worked in cli.'));
    await service.whenIdle();

    clock += 2 * 60_000;
    const f2 = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['11:08 PR #541 merged (Hotfix auth crash)'],
      chats: ['Linus, cli', 'Kim, telegram, waiting on the operator'],
    });
    const res = await service.get(f2);
    expect(res.status === 'pending' || res.stale === true).toBe(true);
    if (runs[1]) {
      runs[1].resolve(ok('PR #541 merged.'));
      await service.whenIdle();
    }
  });

  it('D-15b: queues a follow-up generation when newer facts arrive while an earlier run is in flight', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock, minIntervalMs: DAY_SUMMARY_MIN_INTERVAL_MS });
    const f1 = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['11:05 PR #540 merged (Old task)'],
      chats: ['Linus, cli'],
    });
    await service.get(f1);
    expect(runs).toHaveLength(1);

    clock += 5_000;
    const f2 = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['11:07 PR #541 merged (New hotfix)'],
      chats: ['Linus, cli', 'Forge, telegram'],
    });
    await service.get(f2);

    runs[0].resolve(ok('PR #540 merged.'));
    await service.whenIdle();

    clock += 2_000;
    const after = await service.get(f2);
    expect(runs.length === 2 || after.stale === true).toBe(true);
    if (runs[1]) {
      runs[1].resolve(ok('PR #541 merged.'));
      await service.whenIdle();
    }
  });

  it('D-16: isolates cross-timezone Day Brief caches so UTC clocks are never served fresh to Istanbul viewers', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    const utcFacts = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['15:23 PR #553 merged (Finish and merge Nerve PR #553)'],
    });
    await service.get(utcFacts);
    runs[0].resolve(ok('At 15:23 PR #553 merged cleanly.'));
    await service.whenIdle();

    clock += 60_000;
    const istanbulFacts = facts({
      day: '2026-12-07',
      waiting: [],
      done: ['18:23 PR #553 merged (Finish and merge Nerve PR #553)'],
    });
    const istRes = await service.get(istanbulFacts);
    expect(istRes.text === 'At 15:23 PR #553 merged cleanly.' && istRes.status === 'ready' && !istRes.stale).toBe(false);
    expect(istRes.text ?? '').not.toContain('15:23');

    // Finish Istanbul run; both UTC and Istanbul should then hit cache without thrashing each other.
    if (runs[1]) {
      runs[1].resolve(ok('At 18:23 PR #553 merged cleanly.'));
      await service.whenIdle();
    }
    const utcAgain = await service.get(utcFacts);
    const istAgain = await service.get(istanbulFacts);
    expect(utcAgain).toMatchObject({ status: 'ready', text: 'At 15:23 PR #553 merged cleanly.' });
    expect(istAgain).toMatchObject({ status: 'ready', text: 'At 18:23 PR #553 merged cleanly.' });
    expect(runs).toHaveLength(2);
  });

  it('D-39a: clipSentences and createDaySummary enforce DAY_SUMMARY_MAX_WORDS (45 words)', async () => {
    const longTwoSentences =
      'Linus finished auditing every single layout component across the entire desktop and mobile attention switchboard views while verifying each stylesheet rule against the published design specification document today. ' +
      'Forge also reviewed sixteen pending pull requests and reconciled every stale cron run history record across all active agents.';
    const clippedDirect = clipSentences(longTwoSentences);
    expect(clippedDirect.trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(DAY_SUMMARY_MAX_WORDS);
    expect(clippedDirect).not.toMatch(/\.\.\.$/);

    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    const f1 = facts({ waiting: [] });
    await service.get(f1);
    const shortWordsOver45 =
      'One two bit fix bug ran now ok yes did all ten new PRs got cut and set up by Kim and Lin for ops run. ' +
      'Two red log bad hub API key got hit ten min ago so dev ops put new fix in git now for QA job ok.';
    expect(shortWordsOver45.length).toBeLessThan(360);
    expect(shortWordsOver45.split(/\s+/).length).toBeGreaterThan(DAY_SUMMARY_MAX_WORDS);
    runs[0].resolve(ok(shortWordsOver45));
    await service.whenIdle();

    const res = await service.get(f1);
    expect(res.status).toBe('ready');
    expect((res.text ?? '').trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(DAY_SUMMARY_MAX_WORDS);
    expect(res.text).not.toMatch(/\.\.\.$/);
  });

  it('D-39b: clips cleanly on a sentence boundary instead of truncating mid-sentence with ellipsis', async () => {
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, now: () => clock });
    const f1 = facts({ waiting: [] });
    await service.get(f1);

    const s1 = 'Kim asks whether to deploy the hotfix now and nightly-sync is failing on auth timeout.';
    const s2 = 'Later in the morning Linus finished migrating the kanban store pagination endpoints, verified every integration fixture across the build matrix, updated the telemetry counters for agent sessions, cleaned up the legacy retry backoff queues, and prepared release notes for the upcoming deployment window tomorrow morning.';
    runs[0].resolve(ok(`${s1} ${s2}`));
    await service.whenIdle();

    const res = await service.get(f1);
    expect(res.status).toBe('ready');
    expect(res.text).toBe(s1);
    expect(res.text).not.toMatch(/\.\.\.$/);
  });

  it('D-48a: logs a console.warn when day-summary.json on disk is corrupt instead of silently swallowing it', async () => {
    const filePath = path.join(tmpDir, 'day-summary.json');
    await fs.writeFile(filePath, '{corrupt-json-truncated');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, filePath, now: () => clock });
    await service.get(facts());
    expect(warn).toHaveBeenCalled();
    runs[0].resolve(ok('Recovered.'));
    await service.whenIdle();
    warn.mockRestore();
  });

  it('D-48b: concurrent writers targeting the same filePath use unique temp filenames without ENOENT rename collisions', async () => {
    const filePath = path.join(tmpDir, 'day-summary.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gwA = fakeGateway();
    const gwB = fakeGateway();
    const a = createDaySummary({ rpc: gwA.rpc, filePath, now: () => clock });
    const b = createDaySummary({ rpc: gwB.rpc, filePath, now: () => clock });

    const daysA = Array.from({ length: 12 }, (_, i) => `2026-11-${String(i + 10).padStart(2, '0')}`);
    const daysB = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 10).padStart(2, '0')}`);
    await Promise.all([
      ...daysA.map((day) => a.get(facts({ day }))),
      ...daysB.map((day) => b.get(facts({ day }))),
    ]);
    for (const run of gwA.runs) run.resolve(ok('Summary A.'));
    for (const run of gwB.runs) run.resolve(ok('Summary B.'));
    await Promise.all([a.whenIdle(), b.whenIdle()]);

    const saveWarnings = warn.mock.calls.filter(([msg]) => String(msg).includes('could not save'));
    expect(saveWarnings).toEqual([]);
    warn.mockRestore();
  });

  it('D-48c: cleans up temp file and logs console.warn when rename fails during persist', async () => {
    const dirTarget = path.join(tmpDir, 'day-summary.json');
    await fs.mkdir(dirTarget, { recursive: true });
    await fs.writeFile(path.join(dirTarget, 'keep'), 'x');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc, runs } = fakeGateway();
    const service = createDaySummary({ rpc, filePath: dirTarget, now: () => clock });
    await service.get(facts());
    runs[0].resolve(ok('Done.'));
    await service.whenIdle();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not save'), expect.any(String));
    const entries = await fs.readdir(tmpDir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    warn.mockRestore();
  });
});
