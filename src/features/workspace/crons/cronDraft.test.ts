import { describe, expect, it } from 'vitest';
import { cronChanges } from '../cronForm';
import { JOBS, rawJob, type Raw } from '../cronJobs.testdata';
import { normalizeCronJob } from '../hooks/useCrons';
import { dateShifted, draftOf, draftProblems, formOfDraft, nameFrom, newDraft, scheduleOfDraft, scheduleProblem, stepTime, typedTime, type CronDraft } from './cronDraft';

const NOW = new Date('2026-11-23T10:26').getTime();

/** What a save sends for a job after `edit` in the form. */
function sent(raw: Raw, edit: Partial<CronDraft> = {}) {
  const job = normalizeCronJob(raw);
  return cronChanges(job, formOfDraft({ ...draftOf(job, NOW), ...edit }));
}

const withSchedule = (schedule: Raw): Raw => ({ ...rawJob('a private run'), schedule });

describe('an edit that changes nothing', () => {
  it.each(Object.keys(JOBS))('sends nothing for %s', (kind) => {
    expect(sent(rawJob(kind))).toEqual({ changes: {} });
  });

  it.each<[string, Raw]>([
    ['weekdays written with names', { kind: 'cron', expr: '0 8 * * mon-fri' }],
    ['Sunday as 7', { kind: 'cron', expr: '0 9 * * 7' }],
    ['leading zeros', { kind: 'cron', expr: '00 08 * * *' }],
    ['seconds first', { kind: 'cron', expr: '0 0 9 * * *', tz: 'Asia/Tokyo' }],
    ['a nickname', { kind: 'cron', expr: '@daily' }],
    ['an expression only the gateway may know', { kind: 'cron', expr: '0 9 * * MON#9' }],
    ['45 seconds', { kind: 'every', everyMs: 45_000 }],
    ['a crooked interval', { kind: 'every', everyMs: 1_234_567 }],
    ['24 hours', { kind: 'every', everyMs: 86_400_000 }],
    ['a date with seconds', { kind: 'at', at: '2030-01-15T09:30:42.123Z' }],
    ['a date without a zone', { kind: 'at', at: '2030-01-15T09:30:42' }],
    ['a date that has passed', { kind: 'at', at: '2020-01-15T09:30:42Z' }],
    ['a date as digits', { kind: 'at', at: '1799999999999' }],
    ['a date as a number', { kind: 'at', at: 1_799_999_999_999 }],
    ['a date that nobody here can read', { kind: 'at', at: 'next full moon' }],
    ['a date in a year of five digits', { kind: 'at', at: '+012026-01-01T00:00:00.000Z' }],
    ['no date at all', { kind: 'at' }],
  ])('sends nothing for %s, and has nothing to complain about', (_, schedule) => {
    const raw = withSchedule(schedule);
    expect(sent(raw)).toEqual({ changes: {} });
    expect(draftProblems(draftOf(normalizeCronJob(raw), NOW), 'Atlas', NOW)).toEqual([]);
    expect(sent(raw, { name: 'Other' })).toEqual({ changes: { name: 'Other' } });
  });

  it('sends nothing after a look at every kind of schedule', () => {
    for (const when of ['days', 'every', 'once', 'expression'] as const) {
      const job = normalizeCronJob(rawJob('a private run'));
      const looked = { ...draftOf(job, NOW), when };
      expect(cronChanges(job, formOfDraft({ ...looked, when: 'every' }))).toEqual({ changes: {} });
    }
  });
});

describe('how a job opens', () => {
  const opened = (schedule: Raw) => draftOf(normalizeCronJob(withSchedule(schedule)), NOW);

  it('shows one time of day on weekdays as Days, and any other expression as Expression', () => {
    expect(opened({ kind: 'cron', expr: '30 8 * * 1-5' })).toMatchObject({ when: 'days', days: [1, 2, 3, 4, 5], time: '08:30' });
    expect(opened({ kind: 'cron', expr: '0 9 * * *' })).toMatchObject({ when: 'days', time: '09:00' });
    expect(opened({ kind: 'cron', expr: '0 9,13 * * *' })).toMatchObject({ when: 'expression', expr: '0 9,13 * * *' });
    expect(opened({ kind: 'cron', expr: '0 9 1 * *', tz: 'Asia/Tokyo' })).toMatchObject({ when: 'expression', tz: 'Asia/Tokyo' });
  });

  it('shows an interval with its own unit, and a date on the reader’s clock', () => {
    expect(opened({ kind: 'every', everyMs: 45_000 })).toMatchObject({ when: 'every', count: '45', unit: 'second' });
    expect(opened({ kind: 'every', everyMs: 5_400_000 })).toMatchObject({ count: '90', unit: 'minute' });
    expect(opened({ kind: 'at', at: new Date(2026, 11, 2, 10, 0, 42).toISOString() })).toMatchObject({ when: 'once', date: '2026-12-02', time: '10:00' });
  });

  it('has no fields for a command, or for a schedule that follows something else', () => {
    expect(draftOf(normalizeCronJob(rawJob('a command')), NOW).payloadKind).toBeNull();
    expect(draftOf(normalizeCronJob(rawJob('a job that follows a stream')), NOW).when).toBeNull();
  });
});

describe('what a new cron saves', () => {
  const created = (edit: Partial<CronDraft>) => cronChanges(null, formOfDraft({ ...newDraft(NOW), message: 'Draft the changelog post from the changes merged. Then stop.', ...edit }));

  it('saves days as an expression, and names itself after the task', () => {
    expect(created({ days: [1], time: '14:00', agent: 'scout' })).toEqual({ changes: {
      name: 'Draft the changelog post', sessionKey: 'agent:scout:main', schedule: { kind: 'cron', expr: '0 14 * * 1' }, sessionTarget: 'isolated',
      payload: { kind: 'agentTurn', message: 'Draft the changelog post from the changes merged. Then stop.' }, delivery: { mode: 'none' },
    } });
  });

  it.each<[string, Partial<CronDraft>, Raw]>([
    ['days in a zone', { days: [6, 0], time: '9', tz: 'Asia/Tokyo' }, { kind: 'cron', expr: '0 9 * * 6,0', tz: 'Asia/Tokyo' }],
    ['an interval', { when: 'every', count: '2', unit: 'hour' }, { kind: 'every', everyMs: 7_200_000 }],
    ['a date, without the zone', { when: 'once', date: '2026-12-02', time: '10:00', tz: 'Asia/Tokyo' }, { kind: 'at', at: new Date(2026, 11, 2, 10).toISOString() }],
    ['an expression as typed', { when: 'expression', expr: ' */15 9-17 * * 1-5 ' }, { kind: 'cron', expr: '*/15 9-17 * * 1-5' }],
  ])('saves %s', (_, edit, schedule) => {
    expect(created(edit)).toMatchObject({ changes: { schedule } });
  });

  it('saves a reminder without a result to send, a model or a limit', () => {
    expect(created({ payloadKind: 'systemEvent', message: 'Renew it.', name: 'Domain', model: 'a/b' })).toEqual({ changes: {
      name: 'Domain', schedule: { kind: 'cron', expr: '0 8 * * 1-5' }, sessionTarget: 'main', payload: { kind: 'systemEvent', text: 'Renew it.' },
    } });
  });
});

describe('the name a cron goes by', () => {
  it.each([
    ['Draft the changelog post from the changes merged since last Monday.', 'Draft the changelog post'],
    ['The domain runs out on Friday. Renew it today.', 'The domain runs out'],
    ['check my inbox', 'Check my inbox'],
    ['Write, then stop', 'Write'],
    ['  \n', ''],
  ])('%s', (message, name) => expect(nameFrom(message)).toBe(name));

  it('leaves the old name when it is cleared on an edit', () => {
    expect(sent(rawJob('a private run'), { name: ' ' })).toEqual({ changes: {} });
  });
});

describe('typing a time', () => {
  it('reads what people type', () => {
    expect(['8', '08:05', '0830', '8.30', '23:59'].map(typedTime)).toEqual([
      { hour: 8, minute: 0 }, { hour: 8, minute: 5 }, { hour: 8, minute: 30 }, { hour: 8, minute: 30 }, { hour: 23, minute: 59 },
    ]);
    expect(['', '24:00', '8:5', '8:60', 'noon'].map(typedTime)).toEqual([null, null, null, null, null]);
  });

  it('moves by a quarter of an hour, to the next full one, around midnight too', () => {
    expect([stepTime('14:00', 1), stepTime('14:00', -1), stepTime('14:07', 1), stepTime('14:07', -1), stepTime('00:00', -1), stepTime('23:45', 1), stepTime('x', 1)])
      .toEqual(['14:15', '13:45', '14:15', '14:00', '23:45', '00:00', 'x']);
  });

  it('counts days over the end of a month and a change of the clocks', () => {
    expect([dateShifted('2026-11-30', 1), dateShifted('2027-03-14', 1), dateShifted('2027-01-01', -1)]).toEqual(['2026-12-01', '2027-03-15', '2026-12-31']);
  });
});

describe('what is missing', () => {
  const problems = (edit: Partial<CronDraft>) => draftProblems({ ...newDraft(NOW), message: 'Look.', ...edit }, 'Scout', NOW).map(({ text }) => text);

  it('is named in the order of the form', () => {
    expect(problems({ message: ' ', days: [], deliveryMode: 'announce', channel: 'slack' })).toEqual(['Write what Scout should do.', 'Pick at least one day.', 'Say who gets the result.']);
    expect(problems({ message: '', payloadKind: 'systemEvent', deliveryMode: 'announce' })).toEqual(['Write what the reminder should say.']);
  });

  it.each<[Partial<CronDraft>, string]>([
    [{ time: '25:00' }, 'Write the time as 08:00.'],
    [{ when: 'every', count: '0' }, 'Say how often, for example 30 minutes.'],
    [{ when: 'every', count: '' }, 'Say how often, for example 30 minutes.'],
    [{ when: 'once', date: '2026-11-23', time: '10:00' }, 'That moment has passed. Pick a later one.'],
    [{ when: 'expression', expr: '0 25 * * *' }, '“25” does not work as the hour. Use 0 to 23.'],
    [{ when: 'expression', expr: '0 9 * *' }, 'It needs five parts. The weekday is missing.'],
    [{ deliveryMode: 'announce' }, 'Pick a channel, or keep the result in Nerve.'],
  ])('%j', (edit, text) => expect(problems(edit)).toEqual([text]));

  it('sends an expression that only the gateway can judge', () => {
    const odd = { when: 'expression' as const, expr: '0 9 * * MON#9' };
    expect(scheduleProblem({ ...newDraft(NOW), ...odd }, NOW)).toMatchObject({ blocks: false });
    expect(problems(odd)).toEqual([]);
  });

  it('asks for a recipient only where one was never left out', () => {
    expect(problems({ deliveryMode: 'announce', channel: 'last' })).toEqual([]);
    const announces = draftOf(normalizeCronJob({ ...rawJob('a private run'), delivery: { mode: 'announce' } }), NOW);
    expect(draftProblems(announces, 'Atlas', NOW)).toEqual([]);
  });
});

it('says the schedule of a form for its preview', () => {
  const draft = newDraft(NOW);
  expect(scheduleOfDraft(draft)).toEqual({ kind: 'cron', expr: '0 8 * * 1-5' });
  expect(scheduleOfDraft({ ...draft, days: [] })).toBeNull();
  expect(scheduleOfDraft({ ...draft, when: 'every', count: 'x' })).toBeNull();
  expect(scheduleOfDraft(draftOf(normalizeCronJob(rawJob('a private run')), NOW))).toEqual({ kind: 'every', everyMs: 3_600_000, anchorMs: 1_700_000_000_000 });
});
