/**
 * The fake's jobs routes answer as Hermes v1.0.0 did: each captured request
 * (test/fixtures/hs-03-jobs-*.json) is sent to the fake, and its answer compared with the captured
 * one, the error texts exactly.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { capturedJob, fakeJobs, parseSchedule, type FakeJob } from '../fake-hermes/jobs.js';

interface Capture {
  captured_at: string;
  request: { method: string; path: string; body: unknown };
  response: { status: number; body: Record<string, unknown> };
}

function capture(name: string): Capture {
  return JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures', name), 'utf8')) as Capture;
}

let fake: FakeHermes;
beforeEach(async () => {
  fake = await startFakeHermes();
});
afterEach(async () => {
  await fake.close();
});

/** Send a captured request to the fake, at the time it was captured. */
async function replay(name: string): Promise<{ status: number; body: Record<string, unknown>; want: Capture['response'] }> {
  const c = capture(name);
  fakeJobs(fake).now = () => new Date(c.captured_at);
  const raw = (c.request.body as { _raw?: string } | null)?._raw;
  const body = raw ?? (c.request.body === null ? undefined : JSON.stringify(c.request.body));
  const res = await fetch(`${fake.url}${c.request.path}`, {
    method: c.request.method,
    headers: { Authorization: `Bearer ${FAKE_API_KEY}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body,
  });
  return { status: res.status, body: await res.json() as Record<string, unknown>, want: c.response };
}

const jobOf = (body: Record<string, unknown>) => body.job as FakeJob;

describe('the fake jobs routes, against the captures', () => {
  it('refuses as Hermes does, word for word', async () => {
    for (const name of [
      'hs-03-jobs-create-error-bad-schedule.json',
      'hs-03-jobs-create-error-no-name.json',
      'hs-03-jobs-create-error-long-prompt.json',
      'hs-03-jobs-create-error-bad-timezone.json',
      'hs-03-jobs-get-error-bad-id.json',
      'hs-03-jobs-get-error-unknown.json',
      'hs-03-jobs-delete-error-unknown.json',
      'hs-03-jobs-update-error-no-valid-fields.json',
      'hs-03-jobs-update-error-unknown.json',
    ]) {
      const { status, body, want } = await replay(name);
      expect({ status, body }, name).toEqual({ status: want.status, body: want.body });
    }
    fakeJobs(fake).seed(capturedJob('hs-03-jobs-get.json'));
    const { status, body, want } = await replay('hs-03-jobs-update-error-bad-schedule.json');
    expect({ status, body }).toEqual({ status: want.status, body: want.body });
  });

  it('creates each schedule form with the record Hermes made', async () => {
    for (const name of [
      'hs-03-jobs-create-cron-expr.json',
      'hs-03-jobs-create-every-2h.json',
      'hs-03-jobs-create-every-monday-9am.json',
      'hs-03-jobs-create-weekdays-at-9am.json',
      'hs-03-jobs-create-interval-30m.json',
      'hs-03-jobs-create-in-45m.json',
      'hs-03-jobs-create-iso-timestamp.json',
      'hs-03-jobs-create-repeat-timezone.json',
    ]) {
      const { status, body, want } = await replay(name);
      const got = jobOf(body);
      const expected = jobOf(want.body);
      expect(status, name).toBe(200);
      expect(Object.keys(got), name).toEqual(Object.keys(expected));
      for (const key of ['name', 'prompt', 'schedule_display', 'repeat', 'enabled', 'state', 'paused_reason', 'deliver', 'origin', 'timezone']) {
        expect(got[key], `${name} ${key}`).toEqual(expected[key]);
      }
      const schedule = got.schedule as Record<string, unknown>;
      const wantSchedule = expected.schedule as Record<string, unknown>;
      expect({ ...schedule, run_at: undefined }, name).toEqual({ ...wantSchedule, run_at: undefined });
      // `in 45m` counts from the request's arrival, a millisecond or so from when it was recorded
      if (wantSchedule.run_at) expect(Math.abs(Date.parse(String(schedule.run_at)) - Date.parse(String(wantSchedule.run_at))), name).toBeLessThan(1_000);
      if (expected.next_run_at) expect(Date.parse(String(got.next_run_at)), name).toBe(Date.parse(String(expected.next_run_at)));
    }
  });

  it('updates, pauses, resumes, runs and deletes a job as Hermes did', async () => {
    const jobs = fakeJobs(fake);
    jobs.seed(capturedJob('hs-03-jobs-get.json'));
    // The captured sequence: edit, switch off and on by PATCH, pause, resume, run now twice, delete
    for (const name of [
      'hs-03-jobs-update.json',
      'hs-03-jobs-update-enabled-false.json',
    ]) {
      const { status, body, want } = await replay(name);
      expect(status, name).toBe(200);
      const got = jobOf(body);
      const expected = jobOf(want.body);
      expect(Object.keys(got), name).toEqual(Object.keys(expected));
      for (const key of ['name', 'prompt', 'schedule', 'schedule_display', 'enabled', 'state', 'paused_at', 'next_run_at']) expect(got[key], `${name} ${key}`).toEqual(expected[key]);
    }
    jobs.jobs.get('07ef41b0e7f1')!.enabled = true;
    for (const name of ['hs-03-jobs-pause.json', 'hs-03-jobs-resume.json', 'hs-03-jobs-run-now.json']) {
      const { status, body, want } = await replay(name);
      expect(status, name).toBe(200);
      const got = jobOf(body);
      const expected = jobOf(want.body);
      expect(Object.keys(got), name).toEqual(Object.keys(expected));
      for (const key of ['enabled', 'state', 'paused_reason', 'manual_run_restore_at', 'manual_run_prompt']) {
        expect(got[key], `${name} ${key}`).toEqual(expected[key]);
      }
      // A run now sets the next run to "now", its own clock's (cron/jobs.py:2233-2239)
      if (expected.manual_run_at) expect(got.next_run_at).toBe(got.manual_run_at);
      else expect(got.next_run_at, name).toEqual(expected.next_run_at);
      expect(typeof got.paused_at, name).toBe(typeof expected.paused_at);
    }
    // The run finished; then a run now with an extra prompt keeps the same slot to come back to
    jobs.finishRun('07ef41b0e7f1', { endedAt: Date.parse('2026-12-09T21:40:59Z') / 1000, noSession: true });
    const withPrompt = await replay('hs-03-jobs-run-now-with-prompt.json');
    expect(jobOf(withPrompt.body)).toMatchObject({
      manual_run_prompt: 'Also add the word EXTRA.',
      manual_run_restore_at: jobOf(withPrompt.want.body).manual_run_restore_at,
      enabled: true,
      state: 'scheduled',
    });
    const deleted = await replay('hs-03-jobs-delete.json');
    expect({ status: deleted.status, body: deleted.body }).toEqual({ status: 200, body: deleted.want.body });
  });

  it('lists enabled jobs, and disabled ones only when asked, with the list\'s extra fields', async () => {
    expect((await replay('hs-03-jobs-list-empty.json')).body).toEqual({ jobs: [] });
    const all = capture('hs-03-jobs-list-include-disabled.json').response.body.jobs as FakeJob[];
    for (const job of all) {
      const record: FakeJob = { ...job };
      delete record.latest_execution;
      delete record.live_execution;
      fakeJobs(fake).seed(record);
    }
    const listed = await replay('hs-03-jobs-list-include-disabled.json');
    expect(listed.body).toEqual(listed.want.body);
    const enabled = await fetch(`${fake.url}/api/jobs`, { headers: { Authorization: `Bearer ${FAKE_API_KEY}` } }).then((r) => r.json()) as { jobs: FakeJob[] };
    expect(enabled.jobs.map((j) => j.id)).toEqual(all.filter((j) => j.enabled).map((j) => j.id));
    // The default list leaves paused jobs out, as captured
    const captured = capture('hs-03-jobs-list.json').response.body.jobs as FakeJob[];
    expect(captured.every((j) => j.enabled === true)).toBe(true);
    expect(Object.keys(enabled.jobs[0])).toEqual(Object.keys(captured[0]));
  });

  it('refuses a cron field with a second step or range, as croniter does, and keeps the plain forms', () => {
    const now = new Date('2026-12-09T21:40:00Z');
    for (const expr of ['*/2/3 * * * *', '1-2-3 * * * *', '0 9-17- * * *', '*/x * * * *', '0 9 * * -1']) {
      expect(() => parseSchedule(expr, now), expr).toThrow(/^Invalid cron expression/);
    }
    for (const expr of ['*/2 * * * *', '1-2 * * * *', '0 9-17/2 * * 1-5', '0 9 * * mon']) {
      expect(parseSchedule(expr, now), expr).toMatchObject({ kind: 'cron', expr });
    }
  });

  it('takes every time zone key Hermes\' zone database resolves, kept as given', async () => {
    const create = (timezone: string) => fetch(`${fake.url}/api/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FAKE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `tz ${timezone}`, schedule: '0 9 * * *', prompt: 'x', timezone }),
    });
    for (const zone of ['Etc/UTC', 'Asia/Calcutta', 'Asia/Kolkata', 'Europe/Istanbul', 'UTC']) {
      const res = await create(zone);
      expect(res.status, zone).toBe(200);
      expect(((await res.json()) as { job: FakeJob }).job.timezone, zone).toBe(zone);
    }
    // Zone keys are file names on Hermes' host: a spelling in another case is not one, alias or not
    for (const zone of ['europe/istanbul', 'Etc/utc', 'etc/UTC', 'Mars/Olympus']) {
      const res = await create(zone);
      expect(res.status, zone).toBe(400);
      expect(await res.json(), zone).toEqual({ error: `Unknown timezone '${zone}'. Use an IANA key from \`zoneinfo.available_timezones()\`, e.g. 'Asia/Hong_Kong'.` });
    }
  });

  /** POST or PATCH a body to the fake, at a set time. */
  async function send(method: string, path: string, body: unknown, at = '2026-01-01T00:00:00Z'): Promise<{ status: number; body: Record<string, unknown> }> {
    fakeJobs(fake).now = () => new Date(at);
    const res = await fetch(`${fake.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${FAKE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  it('finds the next run of a sparse cron expression years ahead, as croniter does', () => {
    const fakeAt = (expr: string, at: string) => {
      fakeJobs(fake).now = () => new Date(at);
      return send('POST', '/api/jobs', { name: expr, schedule: expr, prompt: 'x' }, at);
    };
    return (async () => {
      expect(jobOf((await fakeAt('0 0 29 2 *', '2026-01-01T00:00:00Z')).body).next_run_at).toBe('2028-02-29T00:00:00+00:00');
      expect(jobOf((await fakeAt('0 0 28 2 *', '2026-01-01T00:00:00Z')).body).next_run_at).toBe('2026-02-28T00:00:00+00:00');
      expect(jobOf((await fakeAt('30 8 * * 1-5', '2026-12-09T21:40:52Z')).body).next_run_at).toBe('2026-12-10T08:30:00+00:00');
    })();
  });

  it('reads a time without an offset in the job\'s own zone, and refuses a date not on the calendar', async () => {
    const tokyo = await send('POST', '/api/jobs', { name: 'tokyo', schedule: '2027-01-01T09:00:00', prompt: 'x', timezone: 'Asia/Tokyo' });
    expect(jobOf(tokyo.body).schedule).toEqual({ kind: 'once', run_at: '2027-01-01T09:00:00+09:00', display: 'once at 2027-01-01 09:00' });
    expect(Date.parse(String(jobOf(tokyo.body).next_run_at))).toBe(Date.parse('2027-01-01T00:00:00Z'));
    // An offset of its own wins; no zone is the profile's, UTC in the fake
    expect(jobOf((await send('POST', '/api/jobs', { name: 'z', schedule: '2027-01-01T09:00:00Z', prompt: 'x', timezone: 'Asia/Tokyo' })).body).schedule).toMatchObject({ run_at: '2027-01-01T09:00:00+00:00' });
    expect(jobOf((await send('POST', '/api/jobs', { name: 'u', schedule: '2027-01-01T09:00:00', prompt: 'x' })).body).schedule).toMatchObject({ run_at: '2027-01-01T09:00:00+00:00' });
    // PATCH reads it in the job's zone too
    const id = jobOf(tokyo.body).id;
    const patched = await send('PATCH', `/api/jobs/${id}`, { schedule: '2027-02-01T08:30:00' });
    expect(jobOf(patched.body).schedule).toMatchObject({ run_at: '2027-02-01T08:30:00+09:00' });
    // February 29 of a common year: refused as Python refuses it, not moved to March 1
    const leap = await send('POST', '/api/jobs', { name: 'leap', schedule: '2027-02-29T09:00:00Z', prompt: 'x' });
    expect(leap).toEqual({ status: 400, body: { error: "Invalid timestamp '2027-02-29T09:00:00Z': day 29 must be in range 1..28 for month 2 in year 2027" } });
    expect((await send('POST', '/api/jobs', { name: 'leap28', schedule: '2028-02-29T09:00:00Z', prompt: 'x' })).status).toBe(200);
  });

  /** The `run_at` a create stores for a one-shot, or Hermes' error. */
  async function runAt(schedule: string, timezone?: string): Promise<unknown> {
    const res = await send('POST', '/api/jobs', { name: schedule, schedule, prompt: 'x', ...(timezone ? { timezone } : {}) });
    return res.status === 200 ? (jobOf(res.body).schedule as { run_at: string }).run_at : res.body.error;
  }

  it('refuses a timestamp offset of a day or more, as Python does', async () => {
    // Python refuses an offset of a day or more, and writes `+09:60` as +10:00
    expect(await runAt('2027-01-01T09:00:00+24:00')).toBe("Invalid timestamp '2027-01-01T09:00:00+24:00': offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), not datetime.timedelta(days=1)");
    expect(await runAt('2027-01-01T09:00:00+25:00')).toBe("Invalid timestamp '2027-01-01T09:00:00+25:00': offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), not datetime.timedelta(days=1, seconds=3600)");
    expect(await runAt('2027-01-01T09:00:00-24:00')).toMatch(/not datetime\.timedelta\(days=-1\)$/);
    expect(await runAt('2027-01-01T09:00:00+09:00')).toBe('2027-01-01T09:00:00+09:00');
    expect(await runAt('2027-01-01T09:00:00+09:60')).toBe('2027-01-01T09:00:00+10:00');
    expect(await runAt('2027-01-01T09:00:00-23:30')).toBe('2027-01-01T09:00:00-23:30');
    // A PATCH of a paused job, which computes no next run, is refused the same way
    const paused = await send('POST', '/api/jobs', { name: 'paused', schedule: '30m', prompt: 'x', paused: true });
    const patched = await send('PATCH', `/api/jobs/${jobOf(paused.body).id}`, { schedule: '2027-01-01T09:00:00+24:00' });
    expect(patched.status).toBe(400);
  });

  it('reads a local time a clock change repeats or skips with Python\'s fold 0', async () => {
    // A local time a clock change repeats is its first occurrence (fold 0); a skipped one keeps the offset before
    expect(await runAt('2027-10-31T02:30:00', 'Europe/Berlin')).toBe('2027-10-31T02:30:00+02:00');
    expect(await runAt('2027-10-30T02:30:00', 'Europe/Berlin')).toBe('2027-10-30T02:30:00+02:00');
    expect(await runAt('2027-10-31T03:30:00', 'Europe/Berlin')).toBe('2027-10-31T03:30:00+01:00');
    expect(await runAt('2027-03-28T02:30:00', 'Europe/Berlin')).toBe('2027-03-28T02:30:00+01:00');
    expect(await runAt('2027-03-28T03:30:00', 'Europe/Berlin')).toBe('2027-03-28T03:30:00+02:00');
  });

  it('keeps every fraction digit of a timestamp, as Python does', async () => {
    // Python keeps microseconds, six digits, even under a millisecond
    expect(await runAt('2027-01-01T09:00:00.000001Z')).toBe('2027-01-01T09:00:00.000001+00:00');
    expect(await runAt('2027-01-01T09:00:00.001001+05:30')).toBe('2027-01-01T09:00:00.001001+05:30');
    expect(await runAt('2027-01-01T09:00:00.5Z')).toBe('2027-01-01T09:00:00.500000+00:00');
    expect(await runAt('2027-01-01T09:00:00Z')).toBe('2027-01-01T09:00:00+00:00');
  });

  it('keeps a delivery list as given, and takes a null delivery as Hermes does', async () => {
    expect(jobOf((await send('POST', '/api/jobs', { name: 'l', schedule: '30m', prompt: 'x', deliver: ['telegram:12345'] })).body).deliver).toEqual(['telegram:12345']);
    expect(jobOf((await send('POST', '/api/jobs', { name: 'n', schedule: '30m', prompt: 'x', deliver: null })).body).deliver).toBe('origin');
    expect(jobOf((await send('POST', '/api/jobs', { name: 'a', schedule: '30m', prompt: 'x' })).body).deliver).toBe('local');
  });

  it('leaves out of the default list a job whose `enabled` Python takes as false', async () => {
    const jobs = fakeJobs(fake);
    const base = capturedJob('hs-03-jobs-get.json');
    jobs.seed({ ...base, id: '111111111111', enabled: 0 });
    jobs.seed({ ...base, id: '222222222222', enabled: [] });
    const absent: FakeJob = { ...base, id: '333333333333' };
    delete absent.enabled;
    jobs.seed(absent);
    const list = (query: string) => fetch(`${fake.url}/api/jobs${query}`, { headers: { Authorization: `Bearer ${FAKE_API_KEY}` } }).then((r) => r.json() as Promise<{ jobs: FakeJob[] }>);
    expect((await list('')).jobs.map((j) => j.id)).toEqual(['333333333333']);
    expect((await list('?include_disabled=true')).jobs.map((j) => j.id)).toEqual(['111111111111', '222222222222', '333333333333']);
  });

  it('finishes runs as Hermes does: a stop keeps the streak, a repeat count retires the job, a manual run keeps the slot', () => {
    const jobs = fakeJobs(fake);
    const base = capturedJob('hs-03-jobs-get.json');
    // A stop is not a failure
    const streak = jobs.seed({ ...base, id: '444444444444', failure_streak: 2, schedule: { kind: 'interval', minutes: 60, display: 'every 60m' } });
    jobs.now = () => new Date('2026-12-10T10:00:00Z');
    jobs.finishRun(streak.id, { status: 'cancelled', noSession: true });
    expect(jobs.jobs.get(streak.id)).toMatchObject({ failure_streak: 2, last_error: null, last_status: 'cancelled' });
    jobs.finishRun(streak.id, { status: 'error', error: 'boom', noSession: true });
    expect(jobs.jobs.get(streak.id)).toMatchObject({ failure_streak: 3 });
    // Two scheduled runs of a job that runs twice: the second retires it
    const twice = jobs.seed({ ...base, id: '555555555555', repeat: { times: 2, completed: 0 }, schedule: { kind: 'interval', minutes: 60, display: 'every 60m' } });
    jobs.finishRun(twice.id, { noSession: true });
    expect(jobs.jobs.get(twice.id)).toMatchObject({ repeat: { times: 2, completed: 1 }, enabled: true, state: 'scheduled' });
    jobs.finishRun(twice.id, { noSession: true });
    expect(jobs.jobs.get(twice.id)).toMatchObject({ repeat: { times: 2, completed: 2 }, enabled: false, state: 'completed', next_run_at: null });
    // A manual run: the budget is untouched; a slot still ahead is kept, a passed one is dropped for the next
    const manual = jobs.seed({ ...base, id: '666666666666', repeat: { times: 5, completed: 1 }, schedule: { kind: 'cron', expr: '5 10 * * *', display: '5 10 * * *' } });
    const queue = (restore: string) => Object.assign(manual, { next_run_at: '2026-12-10T10:00:00+00:00', manual_run_at: '2026-12-10T10:00:00+00:00', manual_run_restore_at: restore });
    queue('2026-12-10T10:05:00+00:00');
    jobs.now = () => new Date('2026-12-10T10:03:00Z');
    jobs.finishRun(manual.id, { noSession: true });
    expect(jobs.jobs.get(manual.id)).toMatchObject({ next_run_at: '2026-12-10T10:05:00+00:00', repeat: { times: 5, completed: 1 } });
    queue('2026-12-10T10:05:00+00:00');
    jobs.now = () => new Date('2026-12-10T10:06:00Z');
    jobs.finishRun(manual.id, { noSession: true });
    expect(jobs.jobs.get(manual.id)).toMatchObject({ next_run_at: '2026-12-11T10:05:00+00:00', repeat: { times: 5, completed: 1 } });
  });

  it('answers 501 on every route without its cron module', async () => {
    fakeJobs(fake).available = false;
    const res = await fetch(`${fake.url}/api/jobs`, { headers: { Authorization: `Bearer ${FAKE_API_KEY}` } });
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 501, body: { error: 'Cron module not available' } });
  });
});
