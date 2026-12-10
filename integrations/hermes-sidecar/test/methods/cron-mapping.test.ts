/**
 * The translation between Hermes jobs and OpenClaw's cron jobs (src/methods/cronJobs.ts) and the
 * run-history attribution (src/methods/cronRuns.ts), against jobs and sessions captured from
 * Hermes v1.0.0 (test/fixtures/hs-03-jobs-*.json).
 */
import { describe, expect, it } from 'vitest';
import { normalizeCronJob } from '@/features/workspace/hooks/useCrons';
import { SessionKeys } from '../../src/mapping/sessionKeys.js';
import type { HermesJob } from '../../src/hermes/jobs.js';
import type { HermesSession } from '../../src/hermes/types.js';
import { addToHermes, isoMs, planIsEmpty, planUpdate, runStatusOf, scheduleToHermes, toCronJob, type CronJobView } from '../../src/methods/cronJobs.js';
import { cronRunKeyRule, JobIndex, legacyJobIdOf, readRunTitle, sessionEntry, titleBase, withLastRun } from '../../src/methods/cronRuns.js';
import { captured, capturedJob, capturedJobs, capturedRequest, parseSchedule } from '../fake-hermes/jobs.js';
import { expectValidPayload } from '../helpers/schema.js';

const AGENT = 'hermes';

/** What Nerve's Crons dialog sends back when Save is pressed on an edit it did not change (src/features/workspace/tabs/CronDialog.tsx:262-350). */
function dialogEdit(view: CronJobView, change: (job: ReturnType<typeof normalizeCronJob>) => void = () => {}): Record<string, unknown> {
  const job = normalizeCronJob(view as unknown as Record<string, unknown>);
  change(job);
  const schedule: Record<string, unknown> = job.scheduleKind === 'cron'
    ? { kind: 'cron', expr: job.schedule, ...(job.scheduleTz ? { tz: job.scheduleTz } : {}) }
    : job.scheduleKind === 'every'
      ? { kind: 'every', everyMs: job.everyMs }
      : { kind: 'at', at: new Date(job.at!).toISOString() };
  const payload: Record<string, unknown> = { kind: 'agentTurn', message: job.message!.trim(), ...(job.model ? { model: job.model } : {}) };
  // A delivering job reads back as announce with no channel: the dialog keeps it (preservesExistingImplicitChannel)
  const delivery = job.delivery?.mode === 'announce' ? { mode: 'announce' } : { mode: 'none' };
  return {
    schedule, payload, sessionTarget: 'isolated', delivery, enabled: job.enabled,
    ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
    ...(job.agentId ? { agentId: job.agentId } : {}),
    ...(job.name?.trim() ? { name: job.name.trim() } : {}),
  };
}

const FORMS: Array<[fixture: string, schedule: Record<string, unknown>]> = [
  ['hs-03-jobs-create-cron-expr.json', { kind: 'cron', expr: '0 9 * * *' }],
  ['hs-03-jobs-create-every-2h.json', { kind: 'every', everyMs: 7_200_000 }],
  ['hs-03-jobs-create-every-monday-9am.json', { kind: 'cron', expr: '0 9 * * 1' }],
  ['hs-03-jobs-create-weekdays-at-9am.json', { kind: 'cron', expr: '0 9 * * 1-5' }],
  ['hs-03-jobs-create-interval-30m.json', { kind: 'every', everyMs: 1_800_000 }],
  ['hs-03-jobs-create-in-45m.json', { kind: 'at', at: '2026-12-09T22:25:51.898Z' }],
  ['hs-03-jobs-create-iso-timestamp.json', { kind: 'at', at: '2026-12-31T09:00:00.000Z' }],
  ['hs-03-jobs-create-repeat-timezone.json', { kind: 'every', everyMs: 10_800_000 }],
];

describe('each schedule form Hermes accepts', () => {
  it('the fake parses every captured form as Hermes did', () => {
    for (const [fixture] of FORMS) {
      const file = captured<{ job: HermesJob }>(fixture);
      const request = capturedRequest(fixture).schedule as string;
      const parsed = parseSchedule(request, new Date(Date.parse(String(file.job.created_at))));
      const want = file.job.schedule as unknown as Record<string, unknown>;
      expect({ ...parsed, run_at: parsed.run_at ? isoMs(parsed.run_at) : undefined }, fixture)
        .toEqual({ ...want, run_at: want.run_at ? isoMs(want.run_at) : undefined });
    }
  });

  it('reads as OpenClaw\'s schedule, and writes back to the same Hermes schedule', () => {
    for (const [fixture, schedule] of FORMS) {
      const job = capturedJob(fixture);
      const view = toCronJob(job, AGENT);
      expect(view.schedule, fixture).toEqual(schedule);
      expectValidPayload('hs-03', 'CronJob', view);
      const write = scheduleToHermes('cron.add', view.schedule);
      const again = parseSchedule(write.schedule, new Date(Date.parse(String(job.created_at))));
      const want = job.schedule as Record<string, unknown>;
      // Hermes' phrases come back as the cron expression they stand for; the time of a one-shot to the millisecond
      expect(again.kind, fixture).toBe(want.kind);
      if (want.kind === 'cron') expect(again.expr).toBe(want.expr);
      if (want.kind === 'interval') expect(again).toEqual(want);
      if (want.kind === 'once') expect(isoMs(again.run_at)).toBe(isoMs(want.run_at));
      expect(write.oneShot).toBe(want.kind === 'once');
    }
  });

  it('keeps a cron expression\'s zone as the job\'s timezone, both ways', () => {
    const job = { ...capturedJob('hs-03-jobs-create-cron-expr.json'), timezone: 'Europe/Istanbul' };
    expect(toCronJob(job, AGENT).schedule).toEqual({ kind: 'cron', expr: '0 9 * * *', tz: 'Europe/Istanbul' });
    expect(scheduleToHermes('cron.add', { kind: 'cron', expr: '0 9 * * *', tz: 'Europe/Istanbul' })).toEqual({ schedule: '0 9 * * *', timezone: 'Europe/Istanbul', oneShot: false });
    expect(scheduleToHermes('cron.add', { kind: 'cron', expr: ' 30  8 * * 1-5 ' })).toEqual({ schedule: '30 8 * * 1-5', timezone: null, oneShot: false });
    expect(scheduleToHermes('cron.add', { kind: 'every', everyMs: 300_000 })).toEqual({ schedule: 'every 5m', oneShot: false });
    expect(scheduleToHermes('cron.add', { kind: 'at', at: '2026-12-31T12:00:00+03:00' })).toEqual({ schedule: '2026-12-31T09:00:00.000+00:00', oneShot: true });
  });

  it('refuses a schedule Hermes cannot run exactly, naming the field', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ kind: 'every', everyMs: 90_000 }, /schedule\.everyMs must be a whole number of minutes/],
      [{ kind: 'every', everyMs: 60_000, anchorMs: 5 }, /schedule\.anchorMs has no Hermes equivalent/],
      [{ kind: 'cron', expr: '0 0 9 * * *' }, /schedule\.expr must be a five-field cron expression/],
      [{ kind: 'cron', expr: 'mon 9 * * *' }, /schedule\.expr must be a five-field/],
      [{ kind: 'cron', expr: '0 9 * * *', staggerMs: 30_000 }, /schedule\.staggerMs has no Hermes equivalent/],
      [{ kind: 'cron', expr: '0 9 * * *', tz: 'not a zone!' }, /schedule\.tz must be an IANA time zone name/],
      [{ kind: 'at', at: '2026-12-31T09:00:00' }, /schedule\.at must be an ISO 8601 time with a zone offset/],
      [{ kind: 'at', at: 'in 20m' }, /schedule\.at must be an ISO 8601 time/],
      [{ kind: 'on-exit', command: 'x' }, /schedule\.kind "on-exit" has no Hermes equivalent/],
      [{ kind: 'every', everyMs: 60_000, surprise: 1 }, /schedule\.surprise has no Hermes equivalent/],
      ['0 9 * * *', /schedule must be an object/],
    ];
    for (const [schedule, message] of cases) expect(() => scheduleToHermes('cron.add', schedule), JSON.stringify(schedule)).toThrow(message);
  });
});

describe('a Hermes job as OpenClaw\'s CronJob', () => {
  it('maps every captured job to a valid CronJob', () => {
    const jobs = [
      ...capturedJobs('hs-03-jobs-list.json'),
      ...capturedJobs('hs-03-jobs-list-include-disabled.json'),
      capturedJob('hs-03-jobs-get-after-run.json'),
      capturedJob('hs-03-jobs-run-now.json'),
      capturedJob('hs-03-jobs-pause.json'),
      capturedJob('hs-03-jobs-update.json'),
    ];
    for (const job of jobs) expectValidPayload('hs-03', 'CronJob', toCronJob(job, AGENT));
  });

  it('reads the last run, the next run and the run state', () => {
    const view = toCronJob(capturedJob('hs-03-jobs-get-after-run.json'), AGENT);
    expect(view).toMatchObject({
      id: '07ef41b0e7f1',
      agentId: AGENT,
      name: 'hsr0-cron-expr-renamed',
      enabled: true,
      sessionTarget: 'isolated',
      wakeMode: 'now',
      schedule: { kind: 'cron', expr: '30 8 * * 1-5' },
      payload: { kind: 'agentTurn', message: 'Reply with the single word: hsr0-cron-ok. Do not use any tools. (edited)' },
      delivery: { mode: 'none' },
      state: {
        nextRunAtMs: Date.parse('2026-12-10T08:30:00+00:00'),
        lastRunAtMs: Date.parse('2026-12-09T21:41:00.150Z'),
        lastRunStatus: 'ok',
        lastStatus: 'ok',
        consecutiveErrors: 0,
        lastDeliveryStatus: 'not-requested',
      },
    });
    expect(view.createdAtMs).toBe(Date.parse('2026-12-09T21:40:51.877Z'));
    expect(view.updatedAtMs).toBe(view.state.lastRunAtMs);
    expect(view.description).toBeUndefined();
    // What Nerve's tab makes of it
    expect(normalizeCronJob(view as unknown as Record<string, unknown>)).toMatchObject({
      scheduleKind: 'cron', schedule: '30 8 * * 1-5', payloadKind: 'agentTurn', sessionTarget: 'isolated', lastStatus: 'ok', enabled: true,
    });
  });

  it('lists a paused job as disabled, and a queued run-now as due now', () => {
    expect(toCronJob(capturedJob('hs-03-jobs-pause.json'), AGENT).enabled).toBe(false);
    const queued = toCronJob(capturedJob('hs-03-jobs-run-now.json'), AGENT);
    expect(queued.state.nextRunAtMs).toBe(Date.parse('2026-12-09T21:40:52.038Z'));
    const created = toCronJob(capturedJob('hs-03-jobs-create-every-2h.json'), AGENT);
    expect(created).toMatchObject({ enabled: false, description: 'Hermes job: paused: Created paused; awaiting operator approval..' });
  });

  it('says in words what a job made in Hermes\' own apps has beyond OpenClaw\'s shape', () => {
    const base = capturedJob('hs-03-jobs-get.json');
    const rich: HermesJob = {
      ...base,
      skills: ['github-review'],
      model: 'glm-5.3',
      provider: 'opencode-go',
      deliver: 'telegram:12345',
      repeat: { times: 3, completed: 1 },
      workdir: '/srv/project',
      reasoning_effort: 'high',
      last_status: 'delivery_failed',
      last_delivery_error: 'chat not found',
      last_run_at: '2026-12-09T21:41:00+00:00',
    };
    const view = toCronJob(rich, AGENT);
    expectValidPayload('hs-03', 'CronJob', view);
    expect(view.payload).toEqual({ kind: 'agentTurn', message: base.prompt, model: 'opencode-go/glm-5.3' });
    expect(view.delivery).toEqual({ mode: 'announce' });
    expect(view.state).toMatchObject({ lastRunStatus: 'ok', lastDeliveryStatus: 'not-delivered', lastDeliveryError: 'chat not found' });
    expect(view.description).toBe('Hermes job: also loads the skills github-review; delivers its result to telegram:12345; runs 3 times (1 done); runs in a working directory of its own; reasoning effort high.');
    // No host path reaches the client
    expect(JSON.stringify(view)).not.toContain('/srv/project');
    const promptless = toCronJob({ ...base, prompt: '', skills: ['daily-digest'] }, AGENT);
    expect(promptless.payload.message).toBe('(no prompt: this Hermes job runs the skills daily-digest)');
    expect(toCronJob({ ...base, schedule: 'every tuesday', schedule_display: 'every tuesday' }, AGENT)).toMatchObject({
      schedule: { kind: 'cron', expr: 'every tuesday' },
      description: 'Hermes job: a schedule this sidecar cannot read (Hermes shows "every tuesday").',
    });
  });

  it('gives OpenClaw\'s run status for each of Hermes\' last statuses', () => {
    expect(['ok', 'delivery_failed', 'delivery_queued', 'error', 'blocked_config', 'cancelled', 'suppressed', 'ambiguous', null].map(runStatusOf))
      .toEqual(['ok', 'ok', 'ok', 'error', 'error', 'skipped', 'skipped', undefined, undefined]);
  });
});

describe('cron.add params as a Hermes job', () => {
  /** What Nerve's dialog sends for a new job (CronDialog.tsx, through server/routes/crons.ts normalizeCronTarget). */
  const fromNerve = {
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    payload: { kind: 'agentTurn', message: '  Summarize my inbox.  ' },
    sessionTarget: 'isolated',
    delivery: { mode: 'none' },
    enabled: true,
    sessionKey: 'agent:main:main',
    agentId: 'main',
    name: 'Inbox',
  };

  it('takes what Nerve sends for a new job', () => {
    expect(addToHermes(fromNerve, AGENT)).toEqual({ name: 'Inbox', schedule: '0 9 * * *', prompt: 'Summarize my inbox.', deliver: 'local' });
    expect(addToHermes({ ...fromNerve, name: undefined, enabled: false, schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Europe/Istanbul' } }, AGENT))
      .toEqual({ name: 'Summarize my inbox.', schedule: '0 9 * * *', prompt: 'Summarize my inbox.', deliver: 'local', paused: true, timezone: 'Europe/Istanbul' });
    expect(addToHermes({ ...fromNerve, sessionKey: 'agent:hermes:main', agentId: 'hermes', delivery: undefined, sessionTarget: undefined }, AGENT)).toMatchObject({ deliver: 'local' });
  });

  it('refuses what Hermes has no equivalent for, naming the field', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ payload: { kind: 'systemEvent', text: 'Standup in 10' }, sessionTarget: 'main' }, /payload\.kind "systemEvent" has no Hermes equivalent/],
      [{ sessionTarget: 'main' }, /sessionTarget must be "isolated"/],
      [{ payload: { kind: 'agentTurn', message: 'x', model: 'opencode-go/glm-5.3' } }, /payload\.model cannot be set through Hermes' jobs API/],
      [{ payload: { kind: 'agentTurn', message: 'x', thinking: 'high' } }, /payload\.thinking cannot be set/],
      [{ payload: { kind: 'agentTurn', message: 'x', timeoutSeconds: 60 } }, /payload\.timeoutSeconds has no Hermes equivalent/],
      [{ payload: { kind: 'agentTurn', message: '   ' } }, /payload\.message is required/],
      [{ payload: { kind: 'agentTurn', message: 'x'.repeat(5001) } }, /payload\.message is longer than 5000/],
      [{ delivery: { mode: 'announce', channel: 'telegram', to: '123' } }, /delivery\.mode "announce" cannot be set from here/],
      [{ delivery: { mode: 'none', failureDestination: { to: 'x' } } }, /delivery\.failureDestination has no Hermes equivalent/],
      [{ deleteAfterRun: true }, /deleteAfterRun has no Hermes equivalent/],
      [{ wakeMode: 'next-heartbeat' }, /wakeMode must be "now"/],
      [{ agentId: 'reviewer', sessionKey: 'agent:reviewer:main' }, /agentId names another agent: this gateway runs one agent, hermes/],
      [{ sessionKey: 'agent:hermes:direct:abc' }, /sessionKey has no Hermes equivalent/],
      [{ description: 'notes' }, /description has no Hermes equivalent/],
      [{ name: 'n'.repeat(201) }, /name is longer than 200/],
      [{ surprise: 1 }, /job\.surprise has no Hermes equivalent/],
    ];
    for (const [change, message] of cases) {
      expect(() => addToHermes({ ...fromNerve, ...change }, AGENT), JSON.stringify(change)).toThrow(message);
      expect(() => addToHermes({ ...fromNerve, ...change }, AGENT)).toThrow(/^invalid cron\.add params: /);
    }
  });
});

describe('cron.update against the job as it is', () => {
  const job = capturedJob('hs-03-jobs-get-after-run.json');
  const view = toCronJob(job, AGENT);

  it('sends nothing when Nerve saves an edit it did not change', () => {
    expect(planIsEmpty(planUpdate(job, dialogEdit(view), AGENT))).toBe(true);
    // Hermes' own phrase stays as Hermes wrote it: the expression it stands for is not sent back
    const monday = capturedJob('hs-03-jobs-create-every-monday-9am.json');
    expect(planIsEmpty(planUpdate(monday, dialogEdit(toCronJob(monday, AGENT)), AGENT))).toBe(true);
    const once = capturedJob('hs-03-jobs-create-iso-timestamp.json');
    expect(planIsEmpty(planUpdate(once, dialogEdit(toCronJob(once, AGENT)), AGENT))).toBe(true);
  });

  it('sends only what changed', () => {
    expect(planUpdate(job, dialogEdit(view, (j) => { j.name = 'Morning'; }), AGENT)).toEqual({ patch: { name: 'Morning' } });
    expect(planUpdate(job, dialogEdit(view, (j) => { j.message = 'New prompt'; }), AGENT)).toEqual({ patch: { prompt: 'New prompt' } });
    expect(planUpdate(job, dialogEdit(view, (j) => { j.schedule = '0 7 * * *'; j.scheduleTz = 'Europe/Istanbul'; }), AGENT))
      .toEqual({ patch: { schedule: '0 7 * * *', timezone: 'Europe/Istanbul' } });
    expect(planUpdate(job, dialogEdit(view, (j) => { j.scheduleKind = 'every'; j.everyMs = 3_600_000; }), AGENT)).toEqual({ patch: { schedule: 'every 60m' } });
    expect(planUpdate(job, { enabled: false }, AGENT)).toEqual({ patch: {}, enable: false });
    expect(planUpdate(job, dialogEdit(view, (j) => { j.enabled = false; j.name = 'Off'; }), AGENT)).toEqual({ patch: { name: 'Off' }, enable: false });
    // A zone set in Hermes goes when the expression is saved without one
    const zoned = { ...job, timezone: 'Europe/Istanbul' };
    expect(planUpdate(zoned, { schedule: { kind: 'cron', expr: '30 8 * * 1-5' } }, AGENT)).toEqual({ patch: { schedule: '30 8 * * 1-5', timezone: null } });
  });

  it('keeps what Nerve does not show of a job made in Hermes, and refuses to change what it cannot', () => {
    const rich: HermesJob = { ...job, skills: ['github-review'], model: 'glm-5.3', provider: 'opencode-go', deliver: 'telegram:12345', repeat: { times: 3, completed: 1 } };
    const richView = toCronJob(rich, AGENT);
    expect(planIsEmpty(planUpdate(rich, dialogEdit(richView), AGENT))).toBe(true);
    expect(planUpdate(rich, dialogEdit(richView, (j) => { j.message = 'Shorter'; }), AGENT)).toEqual({ patch: { prompt: 'Shorter' } });
    expect(planUpdate(rich, { delivery: { mode: 'none' } }, AGENT)).toEqual({ patch: { deliver: 'local' } });
    expect(() => planUpdate(rich, dialogEdit(richView, (j) => { j.model = 'opencode-go/deepseek-v4.1-flash'; }), AGENT)).toThrow(/payload\.model cannot be changed/);
    expect(() => planUpdate(rich, { payload: { kind: 'agentTurn', model: null } }, AGENT)).toThrow(/payload\.model cannot be changed/);
    expect(() => planUpdate(job, { delivery: { mode: 'announce' } }, AGENT)).toThrow(/delivery\.mode "announce" cannot be set from here/);
    expect(() => planUpdate(rich, { delivery: { mode: 'announce', channel: 'discord' } }, AGENT)).toThrow(/delivery\.channel cannot be set from here/);
    const promptless: HermesJob = { ...job, prompt: '', skills: ['daily-digest'] };
    expect(planIsEmpty(planUpdate(promptless, dialogEdit(toCronJob(promptless, AGENT)), AGENT))).toBe(true);
    expect(() => planUpdate(promptless, { payload: { kind: 'agentTurn', message: 'Now with a prompt' } }, AGENT)).toThrow(/this Hermes job has no prompt/);
  });

  it('refuses to switch on or reschedule a job that has finished', () => {
    const finished: HermesJob = { ...capturedJob('hs-03-jobs-create-iso-timestamp.json'), enabled: false, state: 'completed', next_run_at: null };
    expect(() => planUpdate(finished, { enabled: true }, AGENT)).toThrow(/enabled cannot be turned on: this Hermes job has finished/);
    expect(() => planUpdate(finished, { schedule: { kind: 'at', at: '2027-01-01T09:00:00Z' } }, AGENT)).toThrow(/schedule cannot change: this Hermes job has finished/);
    expect(planUpdate(finished, { name: 'Done' }, AGENT)).toEqual({ patch: { name: 'Done' } });
  });

  it('refuses unknown or unsupported patch fields', () => {
    expect(() => planUpdate(job, { state: { nextRunAtMs: 1 } }, AGENT)).toThrow(/state cannot be set/);
    expect(() => planUpdate(job, { payload: { kind: 'systemEvent', text: 'x' } }, AGENT)).toThrow(/payload\.kind "systemEvent"/);
    expect(() => planUpdate(job, { schedule: { kind: 'every', everyMs: 30_000 } }, AGENT)).toThrow(/schedule\.everyMs must be a whole number of minutes/);
    expect(() => planUpdate(job, { surprise: true }, AGENT)).toThrow(/patch\.surprise has no Hermes equivalent/);
    expect(() => planUpdate(job, 'x', AGENT)).toThrow(/patch is required/);
  });
});

describe('cron run sessions', () => {
  const keys = new SessionKeys(AGENT);
  const rule = cronRunKeyRule(keys);
  const session = captured<{ data: HermesSession[] }>('hs-03-jobs-sessions-source-cron.json').data[0];
  const renamed = capturedJob('hs-03-jobs-get-after-run.json');

  it('are filed under one cron room, with the key naming the session', () => {
    const key = rule.keyFor(session)!;
    expect(key).toBe(`agent:hermes:cron:jobs:run:${session.id}`);
    expect(rule.sessionIdFor(key)).toBe(session.id);
    expect(rule.keyFor({ ...session, source: 'api_server' })).toBeNull();
    // A pre-1.0 run names its job in its id, and goes under that job
    expect(legacyJobIdOf('cron_07ef41b0e7f1_20261209_214058')).toBe('07ef41b0e7f1');
    expect(rule.keyFor({ ...session, id: 'cron_07ef41b0e7f1_20261209_214058' })).toBe('agent:hermes:cron:07ef41b0e7f1:run:cron_07ef41b0e7f1_20261209_214058');
    for (const other of ['agent:hermes:direct:x', 'agent:other:cron:jobs:run:x', 'agent:hermes:cron:jobs:run:..', 'agent:hermes:cron:jobs:run:h~abc', 'agent:hermes:cron:zzz:run:x']) {
      expect(rule.sessionIdFor(other), other).toBeNull();
    }
  });

  it('are attributed to the job their title names, when exactly one job fits', () => {
    expect(readRunTitle(session.title)).toEqual({ base: 'hsr0-cron-expr-renamed' });
    expect(readRunTitle('Daily digest · Dec 09 21:40 #2')).toEqual({ base: 'Daily digest' });
    expect(readRunTitle('cron 07ef41b0e7f1')).toEqual({ jobId: '07ef41b0e7f1' });
    expect(readRunTitle('cron 07ef41b0e7f1 a75282')).toEqual({ jobId: '07ef41b0e7f1' });
    expect(readRunTitle('A chat about cron · notes')).toBeNull();
    expect(titleBase(`  ${'x'.repeat(70)}  y `)).toBe('x'.repeat(60));
    expect(titleBase('Morning\n\tdigest')).toBe('Morning digest');

    expect(new JobIndex([renamed]).jobOf(session)).toBe('07ef41b0e7f1');
    // Two jobs whose names begin alike cannot be told apart
    const twin = { ...renamed, id: '0123456789ab' };
    expect(new JobIndex([renamed, twin]).jobOf(session)).toBeNull();
    // A job made after the run cannot own it
    const later = { ...renamed, created_at: '2026-12-10T09:00:00+00:00' };
    expect(new JobIndex([later]).jobOf(session)).toBeNull();
    expect(new JobIndex([renamed, later]).jobOf(session)).toBe('07ef41b0e7f1');
    // A nameless job's runs are titled from its prompt
    const nameless = { ...renamed, name: String(renamed.prompt).slice(0, 50).trim() };
    expect(new JobIndex([nameless]).jobOf({ ...session, title: `${titleBase(String(renamed.prompt))} · Dec 09 21:40` })).toBe('07ef41b0e7f1');
    expect(new JobIndex([renamed]).jobOf({ ...session, title: null })).toBeNull();
  });

  it('read as run entries, with the job\'s own last run laid over its session', () => {
    const entry = sessionEntry(session, renamed, renamed.id)!;
    expect(entry).toEqual({
      ts: 1_796_852_459_023,
      jobId: '07ef41b0e7f1',
      jobName: 'hsr0-cron-expr-renamed',
      action: 'finished',
      status: 'ok',
      runAtMs: 1_796_852_456_950,
      durationMs: 2_073,
      sessionId: session.id,
      model: 'deepseek-v4.1-flash',
      usage: { input_tokens: 10_440, output_tokens: 38, cache_read_tokens: 768, cache_write_tokens: 0 },
    });
    expectValidPayload('hs-03', 'CronRunLogEntry', entry);
    expect(sessionEntry({ ...session, ended_at: null }, renamed, renamed.id)).toBeNull();

    // The captured job ran about a second after this session ended: the same run
    const failed = { ...renamed, last_status: 'error', last_error: 'model unreachable' };
    expect(withLastRun([entry], failed)).toEqual([{ ...entry, status: 'error', error: 'model unreachable' }]);
    // With no session for its last run, the job's own record is the entry
    const alone = withLastRun([], renamed);
    expect(alone).toEqual([{ ts: Date.parse('2026-12-09T21:41:00.150Z'), jobId: '07ef41b0e7f1', jobName: 'hsr0-cron-expr-renamed', action: 'finished', status: 'ok' }]);
    expectValidPayload('hs-03', 'CronRunLogEntry', alone[0]);
    expect(withLastRun([entry], capturedJob('hs-03-jobs-get.json'))).toEqual([entry]);
  });
});
