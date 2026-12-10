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
    for (const zone of ['Etc/UTC', 'Asia/Calcutta', 'Europe/Istanbul', 'UTC']) {
      const res = await create(zone);
      expect(res.status, zone).toBe(200);
      expect(((await res.json()) as { job: FakeJob }).job.timezone, zone).toBe(zone);
    }
    for (const zone of ['europe/istanbul', 'Mars/Olympus']) {
      const res = await create(zone);
      expect(res.status, zone).toBe(400);
      expect(await res.json(), zone).toEqual({ error: `Unknown timezone '${zone}'. Use an IANA key from \`zoneinfo.available_timezones()\`, e.g. 'Asia/Hong_Kong'.` });
    }
  });

  it('answers 501 on every route without its cron module', async () => {
    fakeJobs(fake).available = false;
    const res = await fetch(`${fake.url}/api/jobs`, { headers: { Authorization: `Bearer ${FAKE_API_KEY}` } });
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 501, body: { error: 'Cron module not available' } });
  });
});
