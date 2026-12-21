/**
 * The translation between Hermes jobs and OpenClaw's cron jobs (src/methods/cronJobs.ts) and the
 * run-history attribution (src/methods/cronRuns.ts), against jobs and sessions captured from
 * Hermes v1.0.0 (test/fixtures/cron-jobs-*.json).
 */
import { describe, expect, it } from 'vitest';
import { normalizeCronJob } from '@/features/workspace/hooks/useCrons';
import { SessionKeys } from '../../src/mapping/sessionKeys.js';
import type { HermesJob } from '../../src/hermes/jobs.js';
import type { HermesSession } from '../../src/hermes/types.js';
import type { ExtensionTable } from '../../src/state/store.js';
import { addToHermes, checkScheduleShape, isoMs, planIsEmpty, planUpdate, runStatusOf, scheduleToHermes, toCronJob, type CronJobView } from '../../src/methods/cronJobs.js';
import {
  cronRunKeyRule,
  JobIndex,
  legacyJobIdOf,
  observeNames,
  parseNameHistory,
  readRunTitle,
  sessionEntry,
  titleBase,
  withLastRun,
  type NameHistory,
} from '../../src/methods/cronRuns.js';
import { captured, capturedJob, capturedJobs, capturedRequest, parseSchedule } from '../fake-hermes/jobs.js';
import { expectValidPayload } from '../helpers/schema.js';

const AGENT = 'hermes';

/** A state extension table in memory, as the sidecar's state gives one (src/state/store.ts). */
function memoryTable<T>(): ExtensionTable<T> {
  const map = new Map<string, T>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => { map.delete(key); map.set(key, value); },
    delete: (key) => { map.delete(key); },
    keys: () => [...map.keys()],
    entries: () => [...map.entries()],
    clear: () => map.clear(),
    get size() { return map.size; },
  };
}

/**
 * The dialog's one-shot time round trip: shown to the minute in the browser's zone (`isoToLocal`,
 * src/features/workspace/tabs/CronDialog.tsx:105-115, prefilled at :185), and read back with
 * `new Date(atTime).toISOString()` on Save (:302-304).
 */
function dialogAt(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return new Date(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`).toISOString();
}

/** What Nerve's Crons dialog sends back when Save is pressed on an edit it did not change (src/features/workspace/tabs/CronDialog.tsx:262-350). */
function dialogEdit(view: CronJobView, change: (job: ReturnType<typeof normalizeCronJob>) => void = () => {}): Record<string, unknown> {
  const job = normalizeCronJob(view as unknown as Record<string, unknown>);
  change(job);
  const schedule: Record<string, unknown> = job.scheduleKind === 'cron'
    ? { kind: 'cron', expr: job.schedule, ...(job.scheduleTz ? { tz: job.scheduleTz } : {}) }
    : job.scheduleKind === 'every'
      ? { kind: 'every', everyMs: job.everyMs }
      : { kind: 'at', at: dialogAt(job.at!) };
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
  ['cron-jobs-create-cron-expr.json', { kind: 'cron', expr: '0 9 * * *' }],
  ['cron-jobs-create-every-2h.json', { kind: 'every', everyMs: 7_200_000 }],
  ['cron-jobs-create-every-monday-9am.json', { kind: 'cron', expr: '0 9 * * 1' }],
  ['cron-jobs-create-weekdays-at-9am.json', { kind: 'cron', expr: '0 9 * * 1-5' }],
  ['cron-jobs-create-interval-30m.json', { kind: 'every', everyMs: 1_800_000 }],
  ['cron-jobs-create-in-45m.json', { kind: 'at', at: '2026-12-09T22:25:51.898Z' }],
  ['cron-jobs-create-iso-timestamp.json', { kind: 'at', at: '2026-12-31T09:00:00.000Z' }],
  ['cron-jobs-create-repeat-timezone.json', { kind: 'every', everyMs: 10_800_000 }],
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
      expectValidPayload('cron', 'CronJob', view);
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
    const job = { ...capturedJob('cron-jobs-create-cron-expr.json'), timezone: 'Europe/Istanbul' };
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
      [{ kind: 'at', at: '2026-12-31T09:00:00' }, /schedule\.at must be a valid ISO 8601 date and time with a zone offset/],
      [{ kind: 'at', at: 'in 20m' }, /schedule\.at must be a valid ISO 8601 date and time/],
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
      ...capturedJobs('cron-jobs-list.json'),
      ...capturedJobs('cron-jobs-list-include-disabled.json'),
      capturedJob('cron-jobs-get-after-run.json'),
      capturedJob('cron-jobs-run-now.json'),
      capturedJob('cron-jobs-pause.json'),
      capturedJob('cron-jobs-update.json'),
    ];
    for (const job of jobs) expectValidPayload('cron', 'CronJob', toCronJob(job, AGENT));
  });

  it('reads the last run, the next run and the run state', () => {
    const view = toCronJob(capturedJob('cron-jobs-get-after-run.json'), AGENT);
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
    expect(toCronJob(capturedJob('cron-jobs-pause.json'), AGENT).enabled).toBe(false);
    const queued = toCronJob(capturedJob('cron-jobs-run-now.json'), AGENT);
    expect(queued.state.nextRunAtMs).toBe(Date.parse('2026-12-09T21:40:52.038Z'));
    const created = toCronJob(capturedJob('cron-jobs-create-every-2h.json'), AGENT);
    expect(created).toMatchObject({ enabled: false, description: 'Hermes job: paused: Created paused; awaiting operator approval..' });
  });

  it('says in words what a job made in Hermes\' own apps has beyond OpenClaw\'s shape', () => {
    const base = capturedJob('cron-jobs-get.json');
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
    expectValidPayload('cron', 'CronJob', view);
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

  it('reads `deliver` as Hermes does, whatever its type, and never fails the list on it', () => {
    const base = capturedJob('cron-jobs-get.json');
    const cases: Array<[unknown, 'none' | 'announce', string | undefined]> = [
      [['telegram:1', ' discord:2 '], 'announce', 'delivers its result to telegram:1,discord:2'],
      [[], 'none', undefined],
      [['', '  '], 'none', undefined],
      [['local'], 'none', undefined],
      [null, 'none', undefined],
      ['', 'none', undefined],
      [5, 'announce', 'delivers its result to 5'],
      [{ platform: 'telegram' }, 'announce', 'delivers its result to a target this sidecar cannot read'],
      [['telegram:1', { x: 1 }], 'announce', 'delivers its result to a target this sidecar cannot read'],
      // Hermes compares with "local" exactly (cron/scheduler_delivery.py:981)
      [' local', 'announce', 'delivers its result to local'],
    ];
    for (const [deliver, mode, words] of cases) {
      const view = toCronJob({ ...base, deliver } as HermesJob, AGENT);
      expect(view.delivery, JSON.stringify(deliver)).toEqual({ mode });
      if (words) expect(view.description, JSON.stringify(deliver)).toContain(words);
      else expect(view.description ?? '', JSON.stringify(deliver)).not.toContain('delivers');
      expectValidPayload('cron', 'CronJob', view);
    }
  });

  it('checks the type of every field it reads, as a hand-edited jobs file can hold anything', () => {
    const base = capturedJob('cron-jobs-get.json');
    const odd = {
      ...base,
      enabled: 0,
      repeat: 'forever',
      enabled_toolsets: [{ name: 'web' }, 'terminal'],
      skills: 'github-review',
      failure_streak: '2',
      no_agent: 'yes',
      model: { id: 'x' },
      fire_claim: ['x'],
      created_at: '2026-12-09T21:40:51',
      next_run_at: '2027-02-29T09:00:00+00:00',
      last_run_at: 1_796_852_460,
    } as unknown as HermesJob;
    const view = toCronJob(odd, AGENT);
    expectValidPayload('cron', 'CronJob', view);
    expect(view).toMatchObject({ enabled: false, createdAtMs: 0, payload: { kind: 'agentTurn', message: base.prompt } });
    expect(view.payload.model).toBeUndefined();
    expect(view.state.nextRunAtMs).toBeUndefined();
    expect(view.state.lastRunAtMs).toBeUndefined();
    expect(view.state.consecutiveErrors).toBeUndefined();
    expect(view.description).toContain('tools limited to terminal');
    expect(view.description).toContain('runs a script instead of an agent turn');
    expect(view.description).not.toContain('runs forever');
    // Python's truth: absent is on, null and 0 are off; a pause marker on a job switched on holds it
    expect(toCronJob({ ...base, enabled: undefined } as HermesJob, AGENT).enabled).toBe(true);
    expect(toCronJob({ ...base, enabled: null } as unknown as HermesJob, AGENT).enabled).toBe(false);
    const half = toCronJob({ ...base, paused_at: '2026-12-09T21:40:51+00:00' }, AGENT);
    expect(half).toMatchObject({ enabled: false, description: 'Hermes job: marked paused, so Hermes does not run it.' });
    // A cron expression of six fields means seconds first to OpenClaw, last to Hermes: not read as one
    const six = toCronJob({ ...base, schedule: { kind: 'cron', expr: '0 9 * * * 30', display: '0 9 * * * 30' }, schedule_display: '0 9 * * * 30' }, AGENT);
    expect(six.description).toContain('a schedule this sidecar cannot read');
    // An id Hermes' API cannot address is listed, and said to be so
    expect(toCronJob({ ...base, id: 'legacy-job' }, AGENT).description).toContain('its id is not one Hermes\' API can address');
  });

  it('reads only real calendar times with an offset', () => {
    expect(isoMs('2026-12-09T21:40:51.877047+00:00')).toBe(Date.parse('2026-12-09T21:40:51.877Z'));
    expect(isoMs('2026-12-10T09:00:00+03:00')).toBe(Date.parse('2026-12-10T06:00:00Z'));
    expect(isoMs('2028-02-29T09:00:00Z')).toBe(Date.parse('2028-02-29T09:00:00Z'));
    for (const bad of ['2027-02-29T09:00:00Z', '2027-04-31T09:00:00Z', '2026-12-31T24:00:00Z', '2026-12-31T09:60:00Z', '2026-12-31T09:00:00+24:00',
      '2026-12-31T09:00:00', '2026-12-31', 'in 20m', 1_796_852_460, null]) {
      expect(isoMs(bad), String(bad)).toBeUndefined();
    }
    expect(() => scheduleToHermes('cron.add', { kind: 'at', at: '2027-02-29T09:00:00Z' })).toThrow(/schedule\.at must be a valid ISO 8601 date and time/);
    expect(scheduleToHermes('cron.add', { kind: 'at', at: '2028-02-29T12:00:00+03:00' })).toEqual({ schedule: '2028-02-29T09:00:00.000+00:00', oneShot: true });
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
  const job = capturedJob('cron-jobs-get-after-run.json');
  const view = toCronJob(job, AGENT);

  it('sends nothing when Nerve saves an edit it did not change', () => {
    expect(planIsEmpty(planUpdate(job, dialogEdit(view), AGENT))).toBe(true);
    // Hermes' own phrase stays as Hermes wrote it: the expression it stands for is not sent back
    const monday = capturedJob('cron-jobs-create-every-monday-9am.json');
    expect(planIsEmpty(planUpdate(monday, dialogEdit(toCronJob(monday, AGENT)), AGENT))).toBe(true);
    const once = capturedJob('cron-jobs-create-iso-timestamp.json');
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
    // A zone set in Hermes goes when the expression is saved without one: the zone alone is sent
    const zoned = { ...job, timezone: 'Europe/Istanbul' };
    expect(planUpdate(zoned, { schedule: { kind: 'cron', expr: '30 8 * * 1-5' } }, AGENT)).toEqual({ patch: { timezone: null } });
  });

  it('sends only the zone when only a cron expression\'s zone changed, so Hermes keeps its own wording', () => {
    const weekdays = capturedJob('cron-jobs-create-weekdays-at-9am.json');
    const edit = dialogEdit(toCronJob(weekdays, AGENT), (j) => { j.scheduleTz = 'Europe/Istanbul'; });
    expect(edit.schedule).toEqual({ kind: 'cron', expr: '0 9 * * 1-5', tz: 'Europe/Istanbul' });
    expect(planUpdate(weekdays, edit, AGENT)).toEqual({ patch: { timezone: 'Europe/Istanbul' } });
    // A new expression with the same zone sends the expression only
    const zoned = { ...weekdays, timezone: 'Europe/Istanbul' };
    expect(planUpdate(zoned, { schedule: { kind: 'cron', expr: '0 10 * * 1-5', tz: 'Europe/Istanbul' } }, AGENT)).toEqual({ patch: { schedule: '0 10 * * 1-5' } });
    // A zone an interval pins is not shown, so a cron schedule sent without one does not clear it
    const interval = { ...capturedJob('cron-jobs-create-repeat-timezone.json'), enabled: true, state: 'scheduled', paused_at: null };
    expect(toCronJob(interval, AGENT).description).toContain('keeps its times in the zone Europe/Istanbul');
    expect(planUpdate(interval, { schedule: { kind: 'cron', expr: '0 7 * * *' } }, AGENT)).toEqual({ patch: { schedule: '0 7 * * *' } });
    expect(planUpdate(interval, { schedule: { kind: 'cron', expr: '0 7 * * *', tz: 'Asia/Tokyo' } }, AGENT)).toEqual({ patch: { schedule: '0 7 * * *', timezone: 'Asia/Tokyo' } });
  });

  it('keeps a one-shot\'s exact time when the dialog sends it back cut to the minute', () => {
    // A one-shot made with `in 45m` has seconds and microseconds (fixture: 22:25:51.898276)
    const once: HermesJob = { ...capturedJob('cron-jobs-create-in-45m.json'), enabled: true, state: 'scheduled', paused_at: null };
    const view = toCronJob(once, AGENT);
    const edit = dialogEdit(view, (j) => { j.name = 'Reminder'; });
    expect(isoMs((edit.schedule as { at: string }).at)).not.toBe(isoMs(view.schedule.kind === 'at' ? view.schedule.at : ''));
    expect(planUpdate(once, edit, AGENT)).toEqual({ patch: { name: 'Reminder' } });
    expect(planIsEmpty(planUpdate(once, dialogEdit(view), AGENT))).toBe(true);
    // A different minute is a change, sent exactly
    expect(planUpdate(once, { schedule: { kind: 'at', at: '2026-12-09T22:27:00.000Z' } }, AGENT)).toEqual({ patch: { schedule: '2026-12-09T22:27:00.000+00:00' } });
  });

  it('refuses an option Hermes has no equivalent for even when the rest of the schedule is unchanged', () => {
    const every = { ...capturedJob('cron-jobs-create-interval-30m.json'), enabled: true, state: 'scheduled', paused_at: null };
    expect(() => planUpdate(every, { schedule: { kind: 'every', everyMs: 1_800_000, tz: 'Asia/Tokyo' } }, AGENT)).toThrow(/schedule\.tz has no Hermes equivalent/);
    expect(() => planUpdate(every, { schedule: { kind: 'every', everyMs: 1_800_000, anchorMs: 5 } }, AGENT)).toThrow(/schedule\.anchorMs has no Hermes equivalent/);
    expect(() => planUpdate(job, { schedule: { kind: 'cron', expr: '30 8 * * 1-5', staggerMs: 5_000 } }, AGENT)).toThrow(/schedule\.staggerMs has no Hermes equivalent/);
    expect(() => planUpdate(job, { schedule: { kind: 'cron', expr: '30 8 * * 1-5', tz: 7 } }, AGENT)).toThrow(/schedule\.tz must be an IANA time zone name/);
    // A schedule the sidecar cannot read is still an unchanged save when it comes back as it was
    const legacy: HermesJob = { ...job, schedule: 'every tuesday', schedule_display: 'every tuesday' };
    expect(planIsEmpty(planUpdate(legacy, dialogEdit(toCronJob(legacy, AGENT)), AGENT))).toBe(true);
    expect(() => planUpdate(legacy, { schedule: { kind: 'cron', expr: 'every tuesday', tz: 'Asia/Tokyo' } }, AGENT)).toThrow(/schedule\.expr must be a five-field/);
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
    const finished: HermesJob = { ...capturedJob('cron-jobs-create-iso-timestamp.json'), enabled: false, state: 'completed', next_run_at: null };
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
  const session = captured<{ data: HermesSession[] }>('cron-jobs-sessions-source-cron.json').data[0];
  const renamed = capturedJob('cron-jobs-get-after-run.json');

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

  it('read their title: the name it was made from, or the job id it names', () => {
    expect(readRunTitle(session.title)).toEqual({ base: 'hsr0-cron-expr-renamed' });
    expect(readRunTitle('Daily digest · Dec 09 21:40 #2')).toEqual({ base: 'Daily digest' });
    expect(readRunTitle('cron 07ef41b0e7f1')).toEqual({ jobId: '07ef41b0e7f1' });
    expect(readRunTitle('cron 07ef41b0e7f1 a75282')).toEqual({ jobId: '07ef41b0e7f1' });
    expect(readRunTitle('A chat about cron · notes')).toBeNull();
    expect(titleBase(`  ${'x'.repeat(70)}  y `)).toBe('x'.repeat(60));
    expect(titleBase('Morning\n\tdigest')).toBe('Morning digest');
    // A pre-1.0 session id and Hermes' untimed fallback title name the job: no name history needed
    const index = new JobIndex([renamed], null, 0);
    expect(index.jobOf({ ...session, title: 'cron 07ef41b0e7f1' })).toBe('07ef41b0e7f1');
    expect(index.jobOf({ ...session, id: 'cron_07ef41b0e7f1_20261209_214058', title: null })).toBe('07ef41b0e7f1');
    // A timed title is a name, even when it looks like an id
    expect(index.jobOf({ ...session, title: '07ef41b0e7f1 · Dec 09 21:40' })).toBeNull();
    expect(index.jobOf({ ...session, _lineage_root_id: { not: 'text' } as unknown as string, title: null })).toBeNull();
  });

  /** A session of a run titled `<name> · ...`, started at `startedMs` and ended 3 s later. */
  const runOf = (name: string, startedMs: number, id = `local-${startedMs}`): HermesSession => ({
    ...session, id, title: `${titleBase(name)} · Dec 09 21:40`, started_at: startedMs / 1000, ended_at: startedMs / 1000 + 3, last_active: startedMs / 1000 + 3,
  });
  const at = (iso: string) => Date.parse(iso);
  const digest = { ...renamed, id: 'aaaaaaaaaaaa', name: 'Digest', last_run_at: null, last_status: null };
  const other = { ...renamed, id: 'bbbbbbbbbbbb', name: 'Other', last_run_at: null, last_status: null };

  it('are linked by name only to the job the sidecar saw hold that name when the run started', () => {
    const history = memoryTable<NameHistory>();
    observeNames(history, [digest, other], at('2026-12-09T08:00:00Z'));
    const oldRun = runOf('Digest', at('2026-12-09T09:00:00Z'));
    observeNames(history, [digest, other], at('2026-12-09T10:00:00Z'));
    // Digest is renamed Morning, then Other takes the name Digest
    const morning = { ...digest, name: 'Morning' };
    observeNames(history, [morning, other], at('2026-12-09T11:00:00Z'), { exact: true });
    const nowDigest = { ...other, name: 'Digest' };
    observeNames(history, [morning, nowDigest], at('2026-12-09T12:00:00Z'), { exact: true });
    const newRun = runOf('Digest', at('2026-12-09T13:00:00Z'));
    const index = new JobIndex([morning, nowDigest], history, at('2026-12-09T14:00:00Z'));
    expect(index.jobOf(oldRun)).toBe(digest.id);
    expect(index.jobOf(newRun)).toBe(other.id);
    // Between the last sight of one name and the first of the next, nothing is proved
    expect(index.jobOf(runOf('Digest', at('2026-12-09T11:30:00Z')))).toBeNull();
    expect(index.jobOf(runOf('Morning', at('2026-12-09T10:30:00Z')))).toBeNull();
    // Before the sidecar first saw the job, nothing either
    expect(index.jobOf(runOf('Digest', at('2026-12-09T07:00:00Z')))).toBeNull();
  });

  it('take a name that looks like another job\'s id for a name', () => {
    const history = memoryTable<NameHistory>();
    // Job A is named with job B's id; B has a name and a prompt of its own
    const a = { ...digest, id: 'aaaaaaaaaaaa', name: 'bbbbbbbbbbbb' };
    const b = { ...other, id: 'bbbbbbbbbbbb' };
    observeNames(history, [a, b], at('2026-12-09T08:00:00Z'));
    const run = runOf('bbbbbbbbbbbb', at('2026-12-09T09:00:00Z'));
    expect(new JobIndex([a, b], history, at('2026-12-09T10:00:00Z')).jobOf(run)).toBe(a.id);
    // A job with neither name nor prompt is titled by its id: then both hold the text, and neither gets the run
    const promptless = { ...b, prompt: '', skills: ['daily-digest'], name: 'daily-digest' };
    const both = memoryTable<NameHistory>();
    observeNames(both, [a, promptless], at('2026-12-09T08:00:00Z'));
    expect(new JobIndex([a, promptless], both, at('2026-12-09T10:00:00Z')).jobOf(run)).toBeNull();
    // Alone, such a job's runs are its own, by the same history
    const alone = memoryTable<NameHistory>();
    observeNames(alone, [promptless], at('2026-12-09T08:00:00Z'));
    expect(new JobIndex([promptless], alone, at('2026-12-09T10:00:00Z')).jobOf(run)).toBe(b.id);
  });

  it('do not let a read asked for before a rename record the old name after the new one', () => {
    const history = memoryTable<NameHistory>();
    observeNames(history, [digest], at('2026-12-09T08:00:00Z'));
    observeNames(history, [{ ...digest, name: 'Morning' }], at('2026-12-09T09:00:00Z'), { exact: true });
    // A list asked for at 08:59, answered after the rename, still says Digest
    observeNames(history, [digest], at('2026-12-09T08:59:00Z'));
    expect(history.get(digest.id)!.s.map((segment) => [segment.f, segment.t])).toEqual([
      [at('2026-12-09T08:00:00Z'), at('2026-12-09T08:00:00Z')],
      [at('2026-12-09T09:00:00Z'), at('2026-12-09T09:00:00Z')],
    ]);
    const index = new JobIndex([{ ...digest, name: 'Morning' }], history, at('2026-12-09T10:00:00Z'));
    expect(index.jobOf(runOf('Digest', at('2026-12-09T09:30:00Z')))).toBeNull();
  });

  it('leave a run unlinked when a job the list left out holds its name', () => {
    const history = memoryTable<NameHistory>();
    observeNames(history, [digest], at('2026-12-09T08:00:00Z'));
    const run = runOf('Digest', at('2026-12-09T09:00:00Z'));
    expect(new JobIndex([digest], history, at('2026-12-09T10:00:00Z')).jobOf(run)).toBe(digest.id);
    // A hand-edited job with an id the API cannot address, under the same name: Hermes runs it too
    const unlisted = [{ id: 'legacy job', name: 'Digest', prompt: 'x' }];
    expect(new JobIndex([digest], history, at('2026-12-09T10:00:00Z'), unlisted).jobOf(run)).toBeNull();
    // Its last-run fallback is off too
    const ran = { ...digest, last_run_at: new Date(at('2026-12-09T09:00:03Z') + 1_000).toISOString().replace('Z', '+00:00') };
    expect(new JobIndex([ran], memoryTable<NameHistory>(), at('2026-12-09T10:00:00Z'), unlisted).jobOf(run)).toBeNull();
    expect(new JobIndex([ran], memoryTable<NameHistory>(), at('2026-12-09T10:00:00Z')).jobOf(run)).toBe(digest.id);
    // A direct id still links
    expect(new JobIndex([digest], history, at('2026-12-09T10:00:00Z'), unlisted).jobOf({ ...run, title: `cron ${digest.id}` })).toBe(digest.id);
  });

  it('leave a run unlinked when two jobs held its name then', () => {
    const history = memoryTable<NameHistory>();
    const twin = { ...other, name: 'Digest' };
    observeNames(history, [digest, twin], at('2026-12-09T08:00:00Z'));
    const index = new JobIndex([digest, twin], history, at('2026-12-09T10:00:00Z'));
    expect(index.jobOf(runOf('Digest', at('2026-12-09T09:00:00Z')))).toBeNull();
  });

  it('link a run from before the sidecar saw the job only when it is the job\'s last, stamped just after', () => {
    const history = memoryTable<NameHistory>();
    const ran = { ...digest, last_run_at: '2026-12-09T07:00:04.100000+00:00', last_status: 'ok' };
    observeNames(history, [ran, other], at('2026-12-09T08:00:00Z'));
    const index = new JobIndex([ran, other], history, at('2026-12-09T08:00:00Z'));
    expect(index.jobOf(runOf('Digest', at('2026-12-09T07:00:00Z')))).toBe(digest.id);
    expect(index.jobOf(runOf('Digest', at('2026-12-09T06:00:00Z')))).toBeNull();
    // Not when another job holds the name now
    const twin = { ...other, name: 'Digest' };
    expect(new JobIndex([ran, twin], history, at('2026-12-09T08:00:00Z')).jobOf(runOf('Digest', at('2026-12-09T07:00:00Z')))).toBeNull();
    // Not when the job list was cut short: no name is proved to be one job's
    expect(new JobIndex([ran, other], null, at('2026-12-09T08:00:00Z')).jobOf(runOf('Digest', at('2026-12-09T07:00:00Z')))).toBeNull();
  });

  it('keep a name history that is bounded, written rarely, and read back only when well formed', () => {
    const history = memoryTable<NameHistory>();
    observeNames(history, [digest], 1_000);
    observeNames(history, [digest], 2_000);
    expect(history.get(digest.id)).toEqual({ s: [{ h: [expect.stringMatching(/^[0-9a-f]{16}$/)], f: 1_000, t: 1_000 }] });
    observeNames(history, [digest], 2_000, { exact: true });
    expect(history.get(digest.id)!.s[0].t).toBe(2_000);
    for (let i = 0; i < 10; i++) observeNames(history, [{ ...digest, name: `Name ${i}` }], 3_000 + i);
    expect(history.get(digest.id)!.s).toHaveLength(6);
    // The state holds hashes, never a job's name
    expect(JSON.stringify(history.entries())).not.toContain('Name');
    // A job the sidecar made owns its name from its creation
    observeNames(history, [other], 9_000, { since: 5_000 });
    expect(history.get(other.id)!.s[0]).toMatchObject({ f: 5_000, t: 9_000 });
    expect(parseNameHistory(history.get(digest.id))).toEqual(history.get(digest.id));
    for (const bad of [null, {}, { s: [] }, { s: [{ h: ['x'], f: 1, t: 2 }] }, { s: [{ h: ['0123456789abcdef'], f: 3, t: 2 }] }, { s: 'x' }]) {
      expect(parseNameHistory(bad), JSON.stringify(bad)).toBeNull();
    }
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
    expectValidPayload('cron', 'CronRunLogEntry', entry);
    expect(sessionEntry({ ...session, ended_at: null }, renamed, renamed.id)).toBeNull();

    // The captured job ran about a second after this session ended: the same run
    const failed = { ...renamed, last_status: 'error', last_error: 'model unreachable' };
    expect(withLastRun([entry], failed)).toEqual([{ ...entry, status: 'error', error: 'model unreachable' }]);
    // With no session for its last run, the job's own record is the entry
    const alone = withLastRun([], renamed);
    expect(alone).toEqual([{ ts: Date.parse('2026-12-09T21:41:00.150Z'), jobId: '07ef41b0e7f1', jobName: 'hsr0-cron-expr-renamed', action: 'finished', status: 'ok' }]);
    expectValidPayload('cron', 'CronRunLogEntry', alone[0]);
    expect(withLastRun([entry], capturedJob('cron-jobs-get.json'))).toEqual([entry]);
  });

  it('keep a last run Hermes recorded without a session apart from the run before it', () => {
    const entry = sessionEntry(session, renamed, renamed.id)!;
    // The session ended at 21:40:59; two minutes later a run was blocked before any session existed
    const blocked = { ...renamed, last_run_at: '2026-12-09T21:43:00+00:00', last_status: 'blocked_config', last_error: 'model not configured' };
    expect(withLastRun([entry], blocked)).toEqual([
      entry,
      { ts: Date.parse('2026-12-09T21:43:00Z'), jobId: renamed.id, jobName: renamed.name, action: 'finished', status: 'error', error: 'model not configured' },
    ]);
    // A job that delivers sends its result before Hermes stamps the run: a longer gap is the same run
    const delivering = { ...blocked, deliver: 'telegram:12345', last_run_at: '2026-12-09T21:42:30+00:00', last_status: 'ok', last_error: null };
    expect(withLastRun([entry], delivering)).toEqual([entry]);
    expect(withLastRun([entry], { ...delivering, last_run_at: '2026-12-09T21:45:00+00:00' })).toHaveLength(2);
  });

  it('rejects Object.prototype property names in schedule.kind as INVALID_REQUEST', () => {
    for (const kind of ['toString', 'constructor', '__proto__', 'valueOf']) {
      expect(() => checkScheduleShape('cron.add', { kind })).toThrow(/has no Hermes equivalent/);
    }
  });
});
