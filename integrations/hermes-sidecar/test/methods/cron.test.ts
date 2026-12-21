/**
 * The cron methods against the fake Hermes: what each one asks Hermes, what it answers, and that a
 * job made in Hermes' own apps survives a round trip through Nerve's Crons tab. Jobs are seeded
 * from captures (test/fixtures/cron-jobs-*.json).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { HermesJob } from '../../src/hermes/jobs.js';
import { nameHistory, queueOf } from '../../src/methods/cron.js';
import { observeNames } from '../../src/methods/cronRuns.js';
import type { FakeHermes } from '../fake-hermes/index.js';
import { capturedJob, capturedJobs, fakeJobs, type FakeJob } from '../fake-hermes/jobs.js';
import { sleep, startHarness, type GatewayClient, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const jobCalls = (fake: FakeHermes) => fake.requests.filter((r) => r.path.startsWith('/api/jobs')).map((r) => `${r.method} ${r.path}`);

/** The error frame of the last failed request, with its details. */
function lastError(c: GatewayClient): Record<string, unknown> | undefined {
  return [...c.frames].reverse().find((f) => f.type === 'res' && f.ok === false)?.error as Record<string, unknown> | undefined;
}

/** Seed the jobs of the captured include_disabled list (four enabled, four paused). */
function seedCaptured(fake: FakeHermes): FakeJob[] {
  // The list adds these two to each job; the stored record has neither (cron/jobs.py:1960)
  return capturedJobs('cron-jobs-list-include-disabled.json').map((job) => {
    const record: FakeJob = { ...job };
    delete record.latest_execution;
    delete record.live_execution;
    return fakeJobs(fake).seed(record);
  });
}

/** As if the sidecar had seen the fake's jobs, under their names now, since `iso`. */
function sawSince(iso: string): void {
  observeNames(nameHistory(h.sidecar.ctx), [...fakeJobs(h.fake).jobs.values()] as HermesJob[], Date.parse(iso));
}

/** A finished cron session in the fake, at epoch seconds. */
function cronSession(fake: FakeHermes, id: string, title: string, startedAt: number, endedAt: number, lastActive = endedAt): void {
  const session = fake.store.createSession({ id, source: 'cron', title, lastActive });
  session.startedAt = startedAt;
  Object.assign(session.extra, { ended_at: endedAt, end_reason: 'cron_complete', user_id: 'cron-owner' });
}

type RunsAnswer = { entries: Array<Record<string, unknown>>; total: number; hasMore: boolean; nextOffset: number | null; partial: boolean };

type ListAnswer = { jobs: Array<Record<string, unknown> & { id: string; enabled: boolean }>; total: number; hasMore: boolean; nextOffset: number | null; offset: number; limit: number };

describe('cron.list', () => {
  it('lists Hermes\' jobs, disabled ones only when asked, as OpenClaw\'s CronJob', async () => {
    let seeded: FakeJob[] = [];
    h = await startHarness({ seed: (fake) => { seeded = seedCaptured(fake); } });
    const c = await h.client();
    expect((c.hello!.features as { methods: string[] }).methods).toEqual(expect.arrayContaining(['cron.list', 'cron.runs', 'cron.add', 'cron.update', 'cron.remove', 'cron.run']));
    const all = await c.request('cron.list', { includeDisabled: true }) as ListAnswer;
    expect(all.jobs.map((j) => j.id)).toEqual(seeded.map((j) => j.id));
    expect(all).toMatchObject({ total: seeded.length, offset: 0, limit: 200, hasMore: false, nextOffset: null });
    for (const job of all.jobs) expectValidPayload('cron', 'CronJob', job);
    // The sidecar always reads disabled jobs too, and filters itself
    expect(h.fake.requests.filter((r) => r.path === '/api/jobs').every((r) => r.query.include_disabled === 'true' || r.query.include_disabled === undefined)).toBe(true);
    const enabledOnly = await c.request('cron.list', {}) as ListAnswer;
    expect(enabledOnly.jobs.map((j) => j.id)).toEqual(seeded.filter((j) => j.enabled !== false).map((j) => j.id));
    expect((await c.request('cron.list', { enabled: 'disabled' }) as ListAnswer).jobs.every((j) => !j.enabled)).toBe(true);
  });

  it('pages, filters and sorts the way Nerve\'s route reads it', async () => {
    h = await startHarness({ seed: (fake) => { seedCaptured(fake); } });
    const c = await h.client();
    const first = await c.request('cron.list', { includeDisabled: true, limit: 5 }) as ListAnswer;
    expect(first).toMatchObject({ hasMore: true, nextOffset: 5, total: 8 });
    const second = await c.request('cron.list', { includeDisabled: true, limit: 5, offset: 5 }) as ListAnswer;
    expect(second).toMatchObject({ hasMore: false, nextOffset: null, total: 8 });
    expect(new Set([...first.jobs, ...second.jobs].map((j) => j.id)).size).toBe(8);
    const byName = await c.request('cron.list', { includeDisabled: true, sortBy: 'name', sortDir: 'desc' }) as ListAnswer;
    expect(byName.jobs.map((j) => j.name)).toEqual([...byName.jobs.map((j) => j.name as string)].sort().reverse());
    expect((await c.request('cron.list', { includeDisabled: true, query: 'HSR0-IN-45M' }) as ListAnswer).jobs.map((j) => j.name)).toEqual(['hsr0-in-45m']);
    expect((await c.request('cron.list', { includeDisabled: true, scheduleKind: 'at' }) as ListAnswer).jobs.map((j) => j.name)).toEqual(['hsr0-iso-timestamp', 'hsr0-in-45m']);
    // Another agent, or a conversation, holds no Hermes job
    expect(await c.request('cron.list', { agentId: 'reviewer' })).toMatchObject({ jobs: [], total: 0 });
    expect(await c.request('cron.list', { sessionKey: 'agent:hermes:main' })).toMatchObject({ jobs: [], total: 0 });
    await expect(c.request('cron.list', { surprise: 1 })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'invalid cron.list params: unexpected property surprise' });
    await expect(c.request('cron.list', { limit: 500 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

describe('cron.add', () => {
  it('creates the job in Hermes from what Nerve\'s dialog sends', async () => {
    h = await startHarness();
    const c = await h.client();
    const job = await c.request('cron.add', {
      schedule: { kind: 'every', everyMs: 3_600_000 },
      payload: { kind: 'agentTurn', message: 'Check the build.' },
      sessionTarget: 'isolated',
      delivery: { mode: 'none' },
      enabled: true,
      sessionKey: 'agent:main:main',
      agentId: 'main',
      name: 'Build check',
    }) as Record<string, unknown> & { id: string };
    expectValidPayload('cron', 'CronAddResult', job);
    const post = h.fake.requests.find((r) => r.method === 'POST' && r.path === '/api/jobs')!;
    expect(post.body).toEqual({ name: 'Build check', schedule: 'every 60m', prompt: 'Check the build.', deliver: 'local' });
    expect(job).toMatchObject({ name: 'Build check', enabled: true, agentId: 'hermes', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Check the build.' }, delivery: { mode: 'none' } });
    expect(fakeJobs(h.fake).jobs.get(job.id)).toMatchObject({ schedule: { kind: 'interval', minutes: 60, display: 'every 60m' }, deliver: 'local', enabled: true });
  });

  it('refuses what Hermes cannot do without asking Hermes, and passes on what Hermes refuses', async () => {
    h = await startHarness();
    const c = await h.client();
    await expect(c.request('cron.add', { name: 'x', schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'systemEvent', text: 'Standup' }, sessionTarget: 'main' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/^invalid cron\.add params: payload\.kind "systemEvent" has no Hermes equivalent/) });
    expect(jobCalls(h.fake).filter((call) => call.startsWith('POST'))).toEqual([]);
    // A one-shot in the past: Hermes' own words come back
    await expect(c.request('cron.add', { name: 'late', schedule: { kind: 'at', at: '2020-01-01T00:00:00Z' }, payload: { kind: 'agentTurn', message: 'x' } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('is more than 120s in the past and cannot be scheduled') });
    await expect(c.request('cron.add', { name: 'tz', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Mars/Olympus' }, payload: { kind: 'agentTurn', message: 'x' } }))
      .rejects.toMatchObject({ message: expect.stringContaining("Unknown timezone 'Mars/Olympus'") });
  });

  it('needs the admin scope', async () => {
    h = await startHarness();
    const c = await h.client({ scopes: ['operator.read'] });
    await expect(c.request('cron.add', { name: 'x', schedule: { kind: 'every', everyMs: 60_000 }, payload: { kind: 'agentTurn', message: 'x' } }))
      .rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|UNAUTHORIZED|INVALID_REQUEST/) });
    await expect(c.request('cron.list', {})).resolves.toMatchObject({ jobs: [] });
    expect(jobCalls(h.fake).filter((call) => call.startsWith('POST'))).toEqual([]);
  });
});

describe('cron.update', () => {
  /** A job made in Hermes' own app: skills, a delivery target, a repeat count and a pinned model. */
  function richJob(fake: FakeHermes): FakeJob {
    return fakeJobs(fake).seed({
      ...capturedJob('cron-jobs-get-after-run.json'),
      skills: ['github-review'],
      skill: 'github-review',
      model: 'glm-5.3',
      provider: 'opencode-go',
      deliver: 'telegram:12345',
      repeat: { times: 5, completed: 2 },
      reasoning_effort: 'high',
    });
  }

  it('round-trips an unchanged edit without writing, and changes only what was changed', async () => {
    let seeded: FakeJob;
    h = await startHarness({ seed: (fake) => { seeded = richJob(fake); } });
    const c = await h.client();
    const [listed] = (await c.request('cron.list', { includeDisabled: true }) as ListAnswer).jobs;
    expect(listed).toMatchObject({ delivery: { mode: 'announce' }, payload: { model: 'opencode-go/glm-5.3' } });
    // What the dialog sends on Save with nothing changed
    const edit = {
      schedule: listed.schedule,
      payload: { kind: 'agentTurn', message: (listed.payload as { message: string }).message, model: 'opencode-go/glm-5.3' },
      sessionTarget: 'isolated',
      delivery: { mode: 'announce' },
      enabled: true,
      agentId: 'hermes',
      name: listed.name,
    };
    const same = await c.request('cron.update', { id: listed.id, patch: edit });
    expect(same).toEqual(listed);
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([]);

    const renamed = await c.request('cron.update', { id: listed.id, patch: { ...edit, name: 'Review digest', payload: { ...edit.payload, message: 'Summarize open reviews.' } } }) as Record<string, unknown>;
    expectValidPayload('cron', 'CronJob', renamed);
    const patch = h.fake.requests.find((r) => r.method === 'PATCH')!;
    expect(patch.body).toEqual({ name: 'Review digest', prompt: 'Summarize open reviews.' });
    // Everything Nerve does not show is as Hermes' app left it
    expect(fakeJobs(h.fake).jobs.get(seeded!.id)).toMatchObject({
      name: 'Review digest', prompt: 'Summarize open reviews.', skills: ['github-review'], model: 'glm-5.3', provider: 'opencode-go',
      deliver: 'telegram:12345', repeat: { times: 5, completed: 2 }, reasoning_effort: 'high', schedule: seeded!.schedule,
    });
  });

  it('switches a job off and on with Hermes\' pause and resume', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    // Nerve's toggle (server/routes/crons.ts: cron.update with patch { enabled })
    expect(await c.request('cron.update', { id, patch: { enabled: false } })).toMatchObject({ enabled: false });
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ enabled: false, state: 'paused' });
    expect(await c.request('cron.update', { id, patch: { enabled: true } })).toMatchObject({ enabled: true });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([`POST /api/jobs/${id}/pause`, `POST /api/jobs/${id}/resume`]);
    // A change and a switch: the change first, then the switch
    await c.request('cron.update', { id, patch: { enabled: false, schedule: { kind: 'cron', expr: '15 6 * * *', tz: 'Europe/Istanbul' } } });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET')).slice(-2)).toEqual([`PATCH /api/jobs/${id}`, `POST /api/jobs/${id}/pause`]);
    expect(h.fake.requests.filter((r) => r.method === 'PATCH').at(-1)!.body).toEqual({ schedule: '15 6 * * *', timezone: 'Europe/Istanbul' });
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ timezone: 'Europe/Istanbul', schedule: { kind: 'cron', expr: '15 6 * * *' }, enabled: false });
  });

  it('says so when the change was saved but Hermes refused the switch', async () => {
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        // A paused one-shot whose time has passed: Hermes refuses to resume it with a 500 "Cannot resume"
        id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-create-in-45m.json'), schedule: { kind: 'once', run_at: '2026-01-01T09:00:00+00:00', display: 'once at 2026-01-01 09:00' } }).id;
      },
    });
    const c = await h.client();
    await expect(c.request('cron.update', { id, patch: { name: 'Renamed', enabled: true } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/^Hermes saved the change to name, but did not resume the job: .*Cannot resume: one-shot time/) });
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ name: 'Renamed', enabled: false });
    // Any other 500 from a pause is an exception, which may have come after the save: unconfirmed
    h.fake.failNext('POST', '/api/jobs/:id/pause', 500);
    const other = fakeJobs(h.fake).seed({ ...capturedJob('cron-jobs-get.json'), id: 'dddddddddddd' }).id;
    await expect(c.request('cron.update', { id: other, patch: { enabled: false } }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/^Hermes did not confirm that it paused the job\. Refresh to see its state\./) });
  });

  it('says a write is unconfirmed, not refused, when Hermes\' answer was lost', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    // A gateway in front of Hermes timing out: the pause may have happened
    h.fake.failNext('POST', '/api/jobs/:id/pause', 504);
    await expect(c.request('cron.update', { id, patch: { name: 'Renamed', enabled: false } })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: expect.stringMatching(/^Hermes saved the change to name, but did not confirm that it paused the job\. Refresh to see its state\./),
    });
    h.fake.failNext('POST', '/api/jobs/:id/pause', 502);
    await expect(c.request('cron.update', { id, patch: { enabled: false } })).rejects.toMatchObject({
      code: 'UNAVAILABLE', message: expect.stringMatching(/^Hermes did not confirm that it paused the job\./),
    });
    h.fake.failNext('PATCH', '/api/jobs/:id', 503);
    await expect(c.request('cron.update', { id, patch: { name: 'Again' } })).rejects.toMatchObject({
      message: expect.stringMatching(/^Hermes did not confirm that it saved the change to name; it may have\. Refresh before trying again\./),
    });
    h.fake.failNext('POST', '/api/jobs', 502);
    await expect(c.request('cron.add', { name: 'x', schedule: { kind: 'every', everyMs: 60_000 }, payload: { kind: 'agentTurn', message: 'x' } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/^Hermes did not confirm that it created the job; it may have/) });
    h.fake.failNext('POST', '/api/jobs/:id/run', 504);
    await expect(c.request('cron.run', { id })).rejects.toMatchObject({ message: expect.stringMatching(/^Hermes did not confirm that it queued the run/) });
    h.fake.failNext('DELETE', '/api/jobs/:id', 502);
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ message: expect.stringMatching(/^Hermes did not confirm that it removed the job/) });
    // A 500 from DELETE, PATCH or create is an exception, not a refusal: Hermes saves a removal
    // before it clears the job's output folder, which can fail after
    h.fake.failNext('DELETE', '/api/jobs/:id', 500);
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/^Hermes did not confirm that it removed the job; it may have\. Refresh before trying again\./) });
    h.fake.failNext('PATCH', '/api/jobs/:id', 500);
    await expect(c.request('cron.update', { id, patch: { name: 'Later' } })).rejects.toMatchObject({ message: expect.stringMatching(/^Hermes did not confirm that it saved the change to name/) });
    h.fake.failNext('POST', '/api/jobs', 500);
    await expect(c.request('cron.add', { name: 'x', schedule: { kind: 'every', everyMs: 60_000 }, payload: { kind: 'agentTurn', message: 'x' } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/^Hermes did not confirm that it created the job/) });
    // A real removal and a real miss still say so
    expect(await c.request('cron.remove', { id })).toEqual({ ok: true, removed: true });
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found/) });
  });

  it('answers a missing job as OpenClaw does, and refuses what Hermes cannot change', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    await expect(c.request('cron.update', { id: '0123456789ab', patch: { name: 'x' } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'Automation not found: 0123456789ab. List automations and retry with a current job id.' });
    expect(lastError(c)).toMatchObject({ details: { code: 'CRON_JOB_NOT_FOUND', jobId: '0123456789ab' } });
    // An id Hermes cannot have is not looked up at all
    const before = h.fake.requests.length;
    await expect(c.request('cron.update', { id: 'job-123', patch: { name: 'x' } })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found: job-123/) });
    expect(h.fake.requests.length).toBe(before);
    await expect(c.request('cron.update', { id, patch: { payload: { kind: 'agentTurn', message: 'x', model: 'opencode-go/glm-5.3' } } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/payload\.model cannot be changed/) });
    await expect(c.request('cron.update', { id, patch: { schedule: { kind: 'cron', expr: 'not a schedule at all' } } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/schedule\.expr must be a five-field cron expression/) });
    await expect(c.request('cron.update', { id, patch: { name: 'x' }, expectedConfigRevision: 'r1' }))
      .rejects.toMatchObject({ message: expect.stringMatching(/expectedConfigRevision has no Hermes equivalent/) });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([]);
  });
});

describe('actions Hermes resolves by id or by name', () => {
  it('never delete, pause or run another job whose name is the id', async () => {
    const base = capturedJob('cron-jobs-get.json');
    h = await startHarness({
      seed: (fake) => {
        // Job cccccccccccc is gone (a stale row in Nerve); another job carries its id as its name
        fakeJobs(fake).seed({ ...base, id: 'bbbbbbbbbbbb', name: 'CCCCCCCCCCCC' });
      },
    });
    const c = await h.client();
    await expect(c.request('cron.remove', { id: 'cccccccccccc' })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found: cccccccccccc/) });
    expect(fakeJobs(h.fake).jobs.has('bbbbbbbbbbbb')).toBe(true);
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([]);
  });

  it('refuse while another job is named like the id, except for what Hermes reaches by id only', async () => {
    const base = capturedJob('cron-jobs-get.json');
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed(base).id;
        fakeJobs(fake).seed({ ...base, id: 'bbbbbbbbbbbb', name: id });
      },
    });
    const c = await h.client();
    const named = new RegExp(`another Hermes job is named ${id}, and Hermes would act on that job if this one were removed first`);
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: named });
    await expect(c.request('cron.run', { id })).rejects.toMatchObject({ message: named });
    await expect(c.request('cron.update', { id, patch: { enabled: false } })).rejects.toMatchObject({ message: named });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([]);
    // A PATCH reaches the exact id only: a rename goes through
    expect(await c.request('cron.update', { id, patch: { name: 'Renamed' } })).toMatchObject({ name: 'Renamed' });
    expect(fakeJobs(h.fake).jobs.get('bbbbbbbbbbbb')).toMatchObject({ name: id, enabled: true });
  });
});

describe('one job\'s changes from this sidecar, one at a time', () => {
  /** Wait until `test` holds; fail when it does not within a second. */
  async function until(test: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 200 && !test(); i++) await sleep(5);
    if (!test()) throw new Error(`timed out waiting for ${what}`);
  }

  it('keeps a pause sent while a run request is on its way', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    const held = h.fake.holdNext('POST', '/api/jobs/:id/run');
    try {
      const run = c.request('cron.run', { id });
      await held.reached;
      const pause = c.request('cron.update', { id, patch: { enabled: false } });
      // The sidecar has taken the pause, and it waits behind the run
      await until(() => queueOf(h.sidecar.ctx).waitingFor(id) === 2, 'the pause to queue');
      held.release();
      await expect(run).resolves.toMatchObject({ ok: true, enqueued: true });
      await expect(pause).resolves.toMatchObject({ enabled: false });
    } finally {
      held.release();
    }
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ enabled: false, state: 'paused' });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([`POST /api/jobs/${id}/run`, `POST /api/jobs/${id}/pause`]);
  });

  it('refuses a run asked for while a pause is on its way', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    const held = h.fake.holdNext('POST', '/api/jobs/:id/pause');
    try {
      const pause = c.request('cron.update', { id, patch: { enabled: false } });
      await held.reached;
      const run = c.request('cron.run', { id });
      await until(() => queueOf(h.sidecar.ctx).waitingFor(id) === 2, 'the run to queue');
      held.release();
      await expect(pause).resolves.toMatchObject({ enabled: false });
      await expect(run).rejects.toMatchObject({ message: expect.stringMatching(/^This job is paused/) });
    } finally {
      held.release();
    }
    expect(jobCalls(h.fake).some((call) => call.endsWith('/run'))).toBe(false);
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ enabled: false, state: 'paused' });
  });

  it('never starts a change that waited past its limit, so a caller that gave up is not overruled', async () => {
    let id = '';
    h = await startHarness({ env: { HERMES_SIDECAR_CRON_QUEUE_WAIT_MS: '100' }, seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    const held = h.fake.holdNext('POST', '/api/jobs/:id/run');
    try {
      const run = c.request('cron.run', { id });
      await held.reached;
      // Nerve's server gives up on a gateway call after 10 s; here the wait limit is 100 ms
      await expect(c.request('cron.update', { id, patch: { enabled: false } })).rejects.toMatchObject({
        code: 'UNAVAILABLE', message: expect.stringMatching(/was not started\. Nothing was sent to Hermes; try again\./),
      });
      held.release();
      await expect(run).resolves.toMatchObject({ enqueued: true });
    } finally {
      held.release();
    }
    await until(() => queueOf(h.sidecar.ctx).size === 0, 'the queue to empty');
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([`POST /api/jobs/${id}/run`]);
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ enabled: true });
  });
});

describe('a Hermes job list larger than the sidecar reads', () => {
  it('still edits, reads and shows history by id, and refuses only what needs every job\'s name', async () => {
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id;
        // One job whose prompt alone is past the 32 MiB the transport reads
        fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), id: 'eeeeeeeeeeee', name: 'Huge', prompt: 'x'.repeat(33 * 1024 * 1024) });
      },
    });
    const c = await h.client();
    // An edit of fields reads and writes by id only
    expect(await c.request('cron.update', { id, patch: { name: 'Renamed' } })).toMatchObject({ name: 'Renamed' });
    await expect(c.request('cron.runs', { id })).resolves.toMatchObject({ partial: true, entries: [] });
    // Remove, pause and run need to know no other job is named like the id: refused, not sent unchecked
    const tooLarge = /Hermes' job list is larger than the sidecar reads \(32 MiB\), so it cannot make sure/;
    await expect(c.request('cron.run', { id })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: tooLarge });
    await expect(c.request('cron.update', { id, patch: { enabled: false } })).rejects.toMatchObject({ message: tooLarge });
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ message: tooLarge });
    await expect(c.request('cron.list', {})).rejects.toMatchObject({ code: 'UNAVAILABLE', message: /Hermes' job list is larger than the sidecar reads \(32 MiB\); Hermes has no paging/ });
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([`PATCH /api/jobs/${id}`]);
  });
});

describe('cron.remove', () => {
  it('deletes the job in Hermes', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    expect(await c.request('cron.remove', { id })).toEqual({ ok: true, removed: true });
    expect(fakeJobs(h.fake).jobs.has(id)).toBe(false);
    await expect(c.request('cron.remove', { id })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found: /) });
    expect(lastError(c)).toMatchObject({ details: { code: 'CRON_JOB_NOT_FOUND', jobId: id } });
    await expect(c.request('cron.remove', { jobId: 'nope' })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found: nope/) });
  });
});

describe('cron.run', () => {
  it('queues the run with Hermes and answers before it starts', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    const answer = await c.request('cron.run', { id, mode: 'force' }) as Record<string, unknown>;
    expect(answer).toMatchObject({ ok: true, enqueued: true, jobId: id });
    expect(answer.ran).toBeUndefined();
    expect(typeof answer.nextRunAtMs).toBe('number');
    expect(jobCalls(h.fake).filter((call) => !call.startsWith('GET'))).toEqual([`POST /api/jobs/${id}/run`]);
    // The run-now carries no extra prompt
    expect(h.fake.requests.find((r) => r.path.endsWith('/run'))!.body).toBeNull();
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ manual_run_at: expect.any(String), manual_run_restore_at: '2026-12-10T09:00:00+00:00' });
  });

  it('does not resume a paused job to run it, and says why it did not run', async () => {
    let paused = '';
    let running = '';
    let finished = '';
    let future = '';
    h = await startHarness({
      seed: (fake) => {
        const jobs = fakeJobs(fake);
        paused = jobs.seed(capturedJob('cron-jobs-pause.json')).id;
        running = jobs.seed({ ...capturedJob('cron-jobs-get.json'), id: 'aaaaaaaaaaaa' }).id;
        jobs.claim(running);
        finished = jobs.seed({ ...capturedJob('cron-jobs-create-iso-timestamp.json'), enabled: false, state: 'completed', next_run_at: null }).id;
        future = jobs.seed({ ...capturedJob('cron-jobs-get.json'), id: 'bbbbbbbbbbbb', next_run_at: '2099-01-01T00:00:00+00:00' }).id;
      },
    });
    const c = await h.client();
    await expect(c.request('cron.run', { id: paused, mode: 'force' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'This job is paused, and Hermes cannot run a paused job without resuming its schedule. Resume the job, then run it.' });
    expect(await c.request('cron.run', { id: paused, mode: 'if-enabled' })).toEqual({ ok: true, ran: false, reason: 'disabled' });
    expect(await c.request('cron.run', { id: running })).toEqual({ ok: true, ran: false, reason: 'already-running' });
    await expect(c.request('cron.run', { id: finished })).rejects.toMatchObject({ message: 'This Hermes job has finished and Hermes will not run it again; create a new job.' });
    expect(await c.request('cron.run', { id: future, mode: 'due' })).toEqual({ ok: true, ran: false, reason: 'not-due' });
    await expect(c.request('cron.run', { id: future, waitTimeoutMs: 5_000 })).rejects.toMatchObject({ message: expect.stringMatching(/waitTimeoutMs cannot be honoured/) });
    expect(jobCalls(h.fake).filter((call) => call.endsWith('/run'))).toEqual([]);
    expect(fakeJobs(h.fake).jobs.get(paused)).toMatchObject({ enabled: false, state: 'paused' });
    // A claim older than Hermes' lease is stale: the job runs
    fakeJobs(h.fake).claim(running, new Date(Date.now() - 600_000));
    expect(await c.request('cron.run', { id: running })).toMatchObject({ ok: true, enqueued: true });
  });

  it('takes a malformed or future-dated claim as holding nothing, as Hermes does', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id; } });
    const c = await h.client();
    for (const claim of [['x'], { by: 'host' }, { at: 'soon' }, { at: '2099-01-01T00:00:00+00:00' }]) {
      fakeJobs(h.fake).jobs.get(id)!.fire_claim = claim;
      expect(await c.request('cron.run', { id }), JSON.stringify(claim)).toMatchObject({ ok: true, enqueued: true });
    }
  });

  it('does not run a job switched on that Hermes still holds paused', async () => {
    let id = '';
    h = await startHarness({ seed: (fake) => { id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), paused_at: '2026-12-09T21:40:51+00:00' }).id; } });
    const c = await h.client();
    await expect(c.request('cron.run', { id })).rejects.toMatchObject({ message: expect.stringMatching(/^This job is paused/) });
    expect(h.fake.requests.some((r) => r.path.endsWith('/run'))).toBe(false);
  });
});

describe('cron.runs', () => {
  it('reports each finished run Hermes can prove, newest first, with the session to open, and says it is partial', async () => {
    let id = '';
    let other = '';
    h = await startHarness({
      seed: (fake) => {
        const jobs = fakeJobs(fake);
        id = jobs.seed(capturedJob('cron-jobs-get.json')).id;
        other = jobs.seed({ ...capturedJob('cron-jobs-get.json'), id: 'cccccccccccc', name: 'Other job', created_at: '2026-12-01T00:00:00+00:00' }).id;
        const t = Date.parse('2026-12-09T22:00:00Z') / 1000;
        jobs.finishRun(id, { endedAt: t, sessionId: 'local-run-1' });
        jobs.finishRun(other, { endedAt: t + 60, sessionId: 'local-other-1' });
        jobs.finishRun(id, { endedAt: t + 120, sessionId: 'local-run-2', status: 'error', error: 'provider timeout' });
      },
    });
    sawSince('2026-12-09T21:00:00Z');
    const c = await h.client();
    const answer = await c.request('cron.runs', { id, limit: 10 }) as { entries: Array<Record<string, unknown>>; total: number; partial: boolean };
    expect(answer).toMatchObject({ total: 2, offset: 0, limit: 10, hasMore: false, nextOffset: null, partial: true });
    expect(answer.entries.map((e) => [e.sessionId, e.status, e.error])).toEqual([['local-run-2', 'error', 'provider timeout'], ['local-run-1', 'ok', undefined]]);
    expect(answer.entries[0]).toMatchObject({ jobId: id, action: 'finished', sessionKey: 'agent:hermes:cron:jobs:run:local-run-2', durationMs: 3_000 });
    for (const entry of answer.entries) expectValidPayload('cron', 'CronRunLogEntry', entry);
    // The run's session opens under that key, as listed
    const history = await c.request('chat.history', { sessionKey: 'agent:hermes:cron:jobs:run:local-run-1' }) as { sessionId: string };
    expect(history.sessionId).toBe('local-run-1');
    const list = await c.request('sessions.list', { limit: 200 }) as { sessions: Array<{ key: string }> };
    expect(list.sessions.map((s) => s.key)).toEqual(expect.arrayContaining(['agent:hermes:cron:jobs:run:local-run-2', 'agent:hermes:cron:jobs:run:local-other-1']));

    const everything = await c.request('cron.runs', { scope: 'all' }) as { entries: Array<Record<string, unknown>> };
    expect(everything.entries.map((e) => e.jobId)).toEqual([id, other, id]);
    expect((await c.request('cron.runs', { id, statuses: ['error'] }) as { entries: unknown[] }).entries).toHaveLength(1);
    expect((await c.request('cron.runs', { id, limit: 1 }) as { hasMore: boolean; nextOffset: number }).nextOffset).toBe(1);
    await expect(c.request('cron.runs', { id: '0123456789ab' })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found/) });
  });

  it('shows a last run that left no session (a script-only job) from the job itself', async () => {
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), no_agent: true, script: 'digest.py' }).id;
        fakeJobs(fake).finishRun(id, { noSession: true, status: 'ok' });
      },
    });
    const c = await h.client();
    const answer = await c.request('cron.runs', { id }) as { entries: Array<Record<string, unknown>> };
    expect(answer.entries).toEqual([{ ts: expect.any(Number), jobId: id, jobName: 'hsr0-cron-expr', action: 'finished', status: 'ok' }]);
  });

  it('reads at most the configured number of cron sessions', async () => {
    let id = '';
    h = await startHarness({
      env: { HERMES_SIDECAR_CRON_RUN_SESSIONS: '50' },
      seed: (fake) => {
        id = fakeJobs(fake).seed(capturedJob('cron-jobs-get.json')).id;
        const t = Date.parse('2026-12-09T22:00:00Z') / 1000;
        for (let i = 0; i < 70; i++) fakeJobs(fake).finishRun(id, { endedAt: t + i * 60, sessionId: `local-many-${i}` });
      },
    });
    sawSince('2026-12-09T21:00:00Z');
    const c = await h.client();
    const answer = await c.request('cron.runs', { id, limit: 200 }) as { entries: unknown[]; total: number };
    expect(answer.total).toBe(50);
    expect(h.fake.requests.filter((r) => r.path === '/api/sessions' && r.query.source === 'cron').map((r) => r.query.limit)).toEqual(['50']);
  });

  it('never moves a job\'s old runs to another job that later takes its name', async () => {
    const digest = { ...capturedJob('cron-jobs-get.json'), id: 'aaaaaaaaaaaa', name: 'Digest', created_at: '2026-12-01T00:00:00+00:00' };
    const other = { ...capturedJob('cron-jobs-get.json'), id: 'bbbbbbbbbbbb', name: 'Other', created_at: '2026-12-01T00:00:00+00:00' };
    h = await startHarness({ seed: (fake) => { fakeJobs(fake).seed(digest); fakeJobs(fake).seed(other); } });
    const c = await h.client();
    await c.request('cron.list', { includeDisabled: true });
    // Digest runs, then is renamed in Nerve, then Other is renamed Digest in Hermes' own app
    const start = Date.now() / 1000;
    fakeJobs(h.fake).finishRun(digest.id, { sessionId: 'local-digest-1', startedAt: start, endedAt: start + 1 });
    await c.request('cron.update', { id: digest.id, patch: { name: 'Morning' } });
    fakeJobs(h.fake).jobs.get(other.id)!.name = 'Digest';
    await c.request('cron.list', { includeDisabled: true });
    expect((await c.request('cron.runs', { id: other.id }) as RunsAnswer).entries).toEqual([]);
    expect((await c.request('cron.runs', { id: digest.id }) as RunsAnswer).entries.map((e) => e.sessionId)).toEqual(['local-digest-1']);
  });

  it('finds the newest runs even when the newest to end was not the latest active', async () => {
    const t0 = Date.parse('2026-12-09T22:00:00Z') / 1000;
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), name: 'Fast', last_run_at: null, last_status: null }).id;
        // A full first page of runs, and one listed after them whose session ended last
        for (let i = 0; i < 200; i++) cronSession(fake, `local-fast-${i}`, `Fast · Dec 09 22:${String(i % 60).padStart(2, '0')}`, t0 + i - 1, t0 + i);
        cronSession(fake, 'local-late', 'Fast · Dec 09 22:04', t0 - 2, t0 + 250, t0 - 1);
      },
    });
    sawSince('2026-12-09T21:00:00Z');
    const c = await h.client();
    const answer = await c.request('cron.runs', { id, limit: 1 }) as RunsAnswer;
    expect(answer.entries.map((e) => e.sessionId)).toEqual(['local-late']);
    expect(h.fake.requests.filter((r) => r.path === '/api/sessions' && r.query.source === 'cron')).toHaveLength(2);
  });

  it('says there is more when the page it stopped on held exactly as many runs as asked for', async () => {
    const t0 = Date.parse('2026-12-09T22:00:00Z') / 1000;
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), name: 'Digest', last_run_at: null, last_status: null }).id;
        fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), id: 'ffffffffffff', name: 'Other', last_run_at: null, last_status: null });
        // Page one: ten recent runs of Digest and 190 much older runs of Other; page two: an older Digest run
        for (let i = 0; i < 10; i++) cronSession(fake, `local-digest-${i}`, 'Digest · Dec 09 22:00', t0 - i * 60 - 2, t0 - i * 60);
        for (let i = 0; i < 190; i++) cronSession(fake, `local-other-${i}`, 'Other · Dec 01 10:00', t0 - 86_400 - i * 60 - 2, t0 - 86_400 - i * 60);
        cronSession(fake, 'local-digest-old', 'Digest · Nov 30 10:00', t0 - 3 * 86_400 - 2, t0 - 3 * 86_400);
      },
    });
    sawSince('2026-11-01T00:00:00Z');
    const c = await h.client();
    const first = await c.request('cron.runs', { id, limit: 10 }) as RunsAnswer;
    expect(first.entries).toHaveLength(10);
    expect(first).toMatchObject({ hasMore: true, nextOffset: 10 });
    const second = await c.request('cron.runs', { id, limit: 10, offset: 10 }) as RunsAnswer;
    expect(second.entries.map((e) => e.sessionId)).toEqual(['local-digest-old']);
    expect(second).toMatchObject({ hasMore: false, nextOffset: null });
  });

  it('stops reading sessions once none further down can end later', async () => {
    const t0 = Date.parse('2026-12-09T22:00:00Z') / 1000;
    let id = '';
    h = await startHarness({
      seed: (fake) => {
        id = fakeJobs(fake).seed({ ...capturedJob('cron-jobs-get.json'), name: 'Hourly', last_run_at: null, last_status: null }).id;
        for (let i = 0; i < 250; i++) cronSession(fake, `local-hourly-${i}`, 'Hourly · Dec 09 22:00', t0 - i * 3600 - 2, t0 - i * 3600);
      },
    });
    sawSince('2026-11-01T00:00:00Z');
    const c = await h.client();
    const answer = await c.request('cron.runs', { id, limit: 5 }) as RunsAnswer;
    expect(answer.entries.map((e) => e.sessionId)).toEqual(['local-hourly-0', 'local-hourly-1', 'local-hourly-2', 'local-hourly-3', 'local-hourly-4']);
    expect(h.fake.requests.filter((r) => r.path === '/api/sessions' && r.query.source === 'cron')).toHaveLength(1);
  });

  it('asks for a job past the read limit instead of calling it missing, and links no run by title then', async () => {
    let last = '';
    h = await startHarness({
      seed: (fake) => {
        const base = capturedJob('cron-jobs-get.json');
        for (let i = 0; i < 2001; i++) fakeJobs(fake).seed({ ...base, id: i.toString(16).padStart(12, '0'), name: `Job ${i}` });
        last = (2000).toString(16).padStart(12, '0');
        fakeJobs(fake).finishRun(last, { sessionId: 'local-beyond' });
      },
    });
    const c = await h.client();
    const listed = await c.request('cron.list', { includeDisabled: true }) as ListAnswer & { truncated?: boolean };
    expect(listed).toMatchObject({ total: 2000, truncated: true });
    const answer = await c.request('cron.runs', { id: last }) as RunsAnswer;
    // Its own last run, from its record; the session is not linked by a title a cut list cannot prove
    expect(answer.entries).toEqual([{ ts: expect.any(Number), jobId: last, jobName: 'Job 2000', action: 'finished', status: 'ok' }]);
    expect(h.fake.requests.some((r) => r.method === 'GET' && r.path === `/api/jobs/${last}`)).toBe(true);
    await expect(c.request('cron.runs', { id: '0123456789ab' })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found/) });
  });
});

describe('jobs Hermes stores with values of another type', () => {
  it('lists them, said truthfully, and never fails the list on them', async () => {
    const base = capturedJob('cron-jobs-get.json');
    h = await startHarness({
      seed: (fake) => {
        const jobs = fakeJobs(fake);
        jobs.seed({ ...base, id: '111111111111', name: 'Fan out', deliver: ['telegram:1', ' discord:2 '] });
        jobs.seed({ ...base, id: '222222222222', name: 'Odd target', deliver: { platform: 'telegram' } });
        jobs.seed({ ...base, id: '333333333333', name: 'Numbered', deliver: 5, enabled: 0 });
        jobs.seed({ ...base, id: 'legacy-job', name: 'Hand made' });
      },
    });
    const c = await h.client();
    const list = await c.request('cron.list', { includeDisabled: true }) as ListAnswer;
    expect(list.jobs.map((j) => [j.id, j.enabled, (j.delivery as { mode: string }).mode])).toEqual([
      ['111111111111', true, 'announce'],
      ['222222222222', true, 'announce'],
      ['333333333333', false, 'announce'],
      ['legacy-job', true, 'none'],
    ]);
    for (const job of list.jobs) expectValidPayload('cron', 'CronJob', job);
    expect(list.jobs[0].description).toContain('delivers its result to telegram:1,discord:2');
    expect(list.jobs[1].description).toContain('a target this sidecar cannot read');
    expect(list.jobs[3].description).toContain('its id is not one Hermes\' API can address');
    // Not addressable through Hermes' API: not found, and Hermes is not asked
    await expect(c.request('cron.update', { id: 'legacy-job', patch: { name: 'x' } })).rejects.toMatchObject({ message: expect.stringMatching(/^Automation not found: legacy-job/) });
  });
});

describe('a Hermes without crons', () => {
  it('advertises no cron method when Hermes says its cron module is missing', async () => {
    h = await startHarness({ seed: (fake) => { fakeJobs(fake).available = false; } });
    const c = await h.client();
    expect((c.hello!.features as { methods: string[] }).methods.some((m) => m.startsWith('cron.'))).toBe(false);
    await expect(c.request('cron.list', {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'unknown method: cron.list' });
  });

  it('keeps the methods when the startup probe fails without an answer about crons', async () => {
    h = await startHarness({ seed: (fake) => { fake.failNext('GET', '/api/jobs', 503); } });
    const c = await h.client();
    expect((c.hello!.features as { methods: string[] }).methods).toEqual(expect.arrayContaining(['cron.list', 'cron.runs', 'cron.add', 'cron.update', 'cron.remove', 'cron.run']));
    await expect(c.request('cron.list', {})).resolves.toMatchObject({ jobs: [] });
    expect(h.fake.requests.filter((r) => r.path === '/api/jobs')).toHaveLength(2);
  });

  it('keeps the methods when Hermes cannot be asked at startup, and reports what it answers later', async () => {
    h = await startHarness();
    const c = await h.client();
    fakeJobs(h.fake).available = false;
    await expect(c.request('cron.list', {})).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/cron module/) });
    fakeJobs(h.fake).available = true;
    await expect(c.request('cron.list', {})).resolves.toMatchObject({ jobs: [] });
  });
});

describe('cron.runs pagination with pins and missing last_active', () => {
  it('deduplicates pinned sessions and does not stop early on null last_active', async () => {
    const t0 = Date.parse('2026-12-09T22:00:00Z') / 1000;
    h = await startHarness({
      seed: (fake) => {
        const job = fakeJobs(fake).seed({
          ...capturedJob('cron-jobs-get.json'),
          id: 'aabbccddeeff',
          name: 'Pinned Cron',
        });
        const pinned = fake.store.createSession({
          id: 'cron_pinned',
          source: 'cron',
          title: `${job.name} · Dec 09 21:00`,
          lastActive: t0 - 10_000,
        });
        pinned.startedAt = t0 - 10_010;
        Object.assign(pinned.extra, { pinned: true, ended_at: t0 - 10_000, end_reason: 'cron_complete', user_id: 'cron-owner' });
        const missingActive = fake.store.createSession({
          id: 'cron_null_active',
          source: 'cron',
          title: `${job.name} · Dec 09 21:55`,
          lastActive: t0 - 200,
        });
        missingActive.startedAt = t0 - 210;
        Object.assign(missingActive.extra, { last_active: null, ended_at: t0 - 200, end_reason: 'cron_complete', user_id: 'cron-owner' });
        const recent = fake.store.createSession({
          id: 'cron_recent',
          source: 'cron',
          title: `${job.name} · Dec 09 22:00`,
          lastActive: t0 - 10,
        });
        recent.startedAt = t0 - 20;
        Object.assign(recent.extra, { ended_at: t0 - 10, end_reason: 'cron_complete', user_id: 'cron-owner' });
      },
    });
    sawSince('2026-12-09T18:00:00Z');
    const c = await h.client();
    const res = await c.request('cron.runs', { id: 'aabbccddeeff', limit: 10 }) as {
      entries: Array<{ sessionId?: string }>;
    };
    const ids = res.entries.map((e) => e.sessionId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['cron_pinned', 'cron_null_active', 'cron_recent']));
  });
});
