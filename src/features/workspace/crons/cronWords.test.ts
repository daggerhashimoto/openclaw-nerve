import { describe, expect, it } from 'vitest';
import type { CronRunEntry } from '../cronReceipts';
import { rawJob, SEND_LINE, type Raw } from '../cronJobs.testdata';
import { normalizeCronJob, type CronJob } from '../hooks/useCrons';
import { cronStanding, destinationOf, headline, limitInWords, matchesSearch, placeInForm, placeInWords, resultInWords, scheduleLine, untilInWords } from './cronWords';
import { nextRunOf, upNext } from './upNext';

const at = (time: string) => new Date(time).getTime();
const NOW = at('2026-11-23T10:26');
const job = (name: string, state: Raw = {}, more: Raw = {}): CronJob => normalizeCronJob({
  id: name, name, enabled: true, schedule: { kind: 'every', everyMs: 1_800_000 }, payload: { kind: 'agentTurn', message: 'Look.' }, delivery: { mode: 'none' }, state, ...more,
});
const run = (time: string, more: Partial<CronRunEntry> = {}): CronRunEntry => ({ at: at(time) + 30_000, runAtMs: at(time), status: 'ok', deliveryStatus: 'not-requested', ...more });
const next = { nextRunAtMs: at('2026-11-23T10:45') };
const said = (cron: CronJob, runs?: CronRunEntry[], started?: { at: number }) => {
  const { state, first, rest, trouble } = cronStanding(cron, { runs, started, agent: 'Atlas', now: NOW });
  return [state, `${first} ${rest}`.trim(), trouble].filter(Boolean);
};

describe('how a cron stands', () => {
  it('says when and why it failed, from the list alone and with its runs', () => {
    const failed = job('a', { ...next, lastRunAtMs: at('2026-11-23T10:15'), lastStatus: 'error', lastError: 'The mail server did not answer. No mail was changed.' });
    const words = ['error', 'Failed at 10:15. It tries again at 10:45, in 19 minutes.', 'Failed at 10:15. The mail server did not answer.'];
    expect(said(failed)).toEqual(words);
    expect(said(failed, [run('2026-11-23T10:15', { status: 'error', error: 'The mail server did not answer.' }), run('2026-11-23T09:45')])).toEqual(words);
    expect(said({ ...failed, enabled: false })).toEqual(['off', 'Off. Its last run, at 10:15, failed.']);
  });

  it('is well again after one good run, also when only the history has it yet', () => {
    const list = job('a', { ...next, lastRunAtMs: at('2026-11-23T09:45'), lastStatus: 'error', lastError: 'x' });
    expect(said(list, [run('2026-11-23T10:15'), run('2026-11-23T09:45', { status: 'error' })])).toEqual(['off', 'Ran at 10:15. Next at 10:45, in 19 minutes.']);
  });

  it('is not called failed when its check went well since', () => {
    const watcher = job('a', { ...next, lastRunAtMs: at('2026-11-23T09:00'), lastStatus: 'error', consecutiveErrors: 0, lastTriggerEvalAtMs: at('2026-11-23T10:20') });
    expect(said(watcher)).toEqual(['off', 'Its check failed at 09:00, and went well at 10:20. Next at 10:45, in 19 minutes.']);
  });

  it.each<[Partial<CronRunEntry>, string]>([
    [{ deliveryStatus: 'delivered' }, 'Ran at 08:00 and was delivered.'],
    [{ deliveryStatus: 'not-delivered' }, 'Ran at 08:00, but the result was not delivered.'],
    [{ result: { outcome: 'needs_attention' } }, 'Ran at 08:00, and Atlas says it needs you.'],
    [{ status: 'skipped' }, 'Skipped at 08:00.'],
    [{}, 'Ran at 08:00.'],
  ])('says how the last run %j went', (more, words) => {
    expect(said(job('a', { nextRunAtMs: at('2026-11-24T08:00'), lastRunAtMs: at('2026-11-23T08:00'), lastStatus: 'ok' }), [run('2026-11-23T08:00', more)])).toEqual(['off', `${words} Next tomorrow at 08:00.`]);
  });

  it('says what it knows from the list when the runs were not read', () => {
    const sent = { nextRunAtMs: at('2026-11-27T08:00'), lastRunAtMs: at('2026-11-20T08:00'), lastStatus: 'ok' };
    expect(said(job('a', { ...sent, lastDeliveryStatus: 'delivered' }))).toEqual(['off', 'Ran on Friday at 08:00 and was delivered. Next on Friday at 08:00.']);
    expect(said(job('a', sent))).toEqual(['off', 'Ran on Friday at 08:00. Next on Friday at 08:00.']);
  });

  it('says who started a run only when it was started here', () => {
    const live = job('a', { runningAtMs: at('2026-11-23T10:25'), lastStatus: 'error', lastRunAtMs: at('2026-11-23T09:00') });
    expect(said(live)).toEqual(['live', 'Running since 10:25.']);
    expect(said(live, undefined, { at: at('2026-11-23T10:25') })).toEqual(['live', 'Running since 10:25, started by you.']);
  });

  it('has words for one that never ran', () => {
    expect(said(job('a', next))).toEqual(['off', 'Has not run yet. It runs at 10:45, in 19 minutes.']);
    expect(said(job('a', {}, { enabled: false }))).toEqual(['off', 'Off, and has not run yet.']);
  });
});

describe('the headline', () => {
  const words = (jobs: CronJob[], started = {}) => { const lead = headline(jobs, { started, now: NOW }); return lead && `${lead.title} / ${lead.note}`; };

  it('names what runs now, else what runs next', () => {
    expect(words([job('Later', { nextRunAtMs: at('2026-11-23T16:00') }), job('Inbox triage', next)])).toBe('Inbox triage runs next / At 10:45, in 19 minutes.');
    const live = job('Market watch', { runningAtMs: at('2026-11-23T10:26') });
    expect(words([live, job('Inbox triage', next)])).toBe('Market watch is running / It started at 10:26.');
    expect(words([live], { 'Market watch': { at: NOW } })).toBe('Market watch is running / You started it at 10:26.');
    expect(words([live, job('Inbox triage', { runningAtMs: NOW })])).toBe('Two crons are running / Market watch and Inbox triage.');
  });

  it('does not count down to a time that has passed, and says when nothing is planned', () => {
    expect(words([job('Late', { nextRunAtMs: at('2026-11-23T10:25') })])).toBe('Late runs next / It is due now.');
    expect(words([job('a', {}, { enabled: false })])).toBe('Nothing is planned / Every cron is off.');
    expect(words([job('a')])).toBe('Nothing is planned / No cron that is on has a time to run at.');
    expect(words([])).toBeNull();
  });
});

describe('where the result goes', () => {
  const goes = (raw: Raw) => resultInWords(destinationOf(normalizeCronJob(raw)));
  const isolated = rawJob('a private run');

  it.each<[string, Raw]>([
    ['The result stays in Nerve', isolated],
    ['The result goes to @sam on Telegram', rawJob('a run in its own conversation')],
    ['The result goes to you', rawJob('a run in the context of a chat')],
    ['The result goes to the last used channel', rawJob('a job that announces wherever the last message came from')],
    ['The result goes to a web address', rawJob('a job with a webhook')],
    ['The result goes to @sam on Telegram', rawJob('a job Nerve once made to send its own result')],
    ['The result goes to the default channel', { ...isolated, delivery: { mode: 'announce' } }],
    ['The result goes to the default recipient on Slack', { ...isolated, delivery: { mode: 'announce', channel: 'slack' } }],
  ])('%s', (words, raw) => expect(goes(raw)).toBe(words));

  it('knows who sends it', () => {
    expect(destinationOf(normalizeCronJob({ ...isolated, payload: { kind: 'agentTurn', message: `Look.${SEND_LINE}` } })).by).toBe('agent');
    expect(destinationOf(normalizeCronJob(rawJob('a run in its own conversation'))).by).toBe('gateway');
  });
});

describe('the line under a name', () => {
  const line = (schedule: Raw, serverZone: string | undefined = 'UTC', zone = 'UTC') => scheduleLine(job('a', {}, { schedule }), { now: Date.parse('2026-11-23T10:26Z'), serverZone, zone });

  it('is the schedule in words, with a short date', () => {
    expect(line({ kind: 'cron', expr: '0 8 * * 1-5' })).toBe('Weekdays at 08:00');
    expect(line({ kind: 'at', at: '2026-11-27T14:00:00Z' })).toBe('Once, Fri 27 Nov');
    expect(line({ kind: 'on-exit', command: 'make' })).toBe('When a command has ended');
  });

  it('names the clock when it is not the reader’s', () => {
    expect(line({ kind: 'cron', expr: '0 8 * * 1-5' }, 'UTC', 'America/New_York')).toBe('Weekdays at 08:00, server time');
    expect(line({ kind: 'cron', expr: '0 8 * * 1-5', tz: 'Asia/Tokyo' })).toBe('Weekdays at 08:00, Tokyo time');
  });
});

it.each([
  [{ sessionTarget: 'isolated' }, '', ''],
  [{ sessionTarget: 'main' }, "It runs in the agent's main chat and shares its context. That stays as it is.", "Once you save, it runs in Forge's main chat and shares its context."],
  [
    { sessionTarget: 'current', sessionKey: 'agent:atlas:slack:7' }, 'It runs with the context of the chat it was made in. That stays as it is.',
    "Once you save, it runs with the context of Forge's main chat, and no longer with that of the chat it was made in.",
  ],
  [{ sessionTarget: 'current', sessionKey: 'agent:atlas:main' }, "It runs with the context of the agent's main chat. That stays as it is.", "Once you save, it runs with the context of Forge's main chat."],
  [
    { sessionTarget: 'session:diary' }, 'It runs in a conversation of its own and remembers earlier runs. That stays as it is.',
    'Once you save, it starts a new conversation with Forge, which does not know the earlier runs.',
  ],
  [{ sessionTarget: 'session:agent:atlas:slack:7' }, "It runs in one of the agent's chats and shares its context. That stays as it is.", ''],
])('says in the form where %j runs, and what another agent changes about it', (job, stays, moves) => {
  expect([placeInForm(job), placeInForm(job, 'Forge')]).toEqual([stays, moves]);
});

it('says who runs it, where, and for how long at most', () => {
  expect(['isolated', undefined, 'main', 'session:diary', 'session:agent:atlas:main', 'session:agent:atlas:slack:7'].map((sessionTarget) => placeInWords({ sessionTarget }))).toEqual([
    'on its own', 'on its own', 'in its main chat', 'in a conversation of its own, which remembers earlier runs', 'in its main chat', 'in one of its chats',
  ]);
  expect(['agent:atlas:slack:7', undefined, 'agent:atlas:main'].map((sessionKey) => placeInWords({ sessionTarget: 'current', sessionKey }))).toEqual([
    'with the context of the chat it was made in', 'with the context of the chat it was made in', 'with the context of its main chat',
  ]);
  expect([30, 90, 300, 5400, 7200, 0, undefined].map(limitInWords)).toEqual([
    'It stops after 30 seconds.', 'It stops after 90 seconds.', 'It stops after 5 minutes.', 'It stops after 90 minutes.', 'It stops after 2 hours.', 'It has no time limit.', '',
  ]);
});

it('counts down over hours for the first run of a new cron, and not to another day', () => {
  expect([at('2026-11-23T14:00'), at('2026-11-23T10:27'), at('2026-11-23T11:26'), at('2026-11-23T22:27'), at('2026-11-24T08:00')].map((time) => untilInWords(time, NOW)))
    .toEqual(['in 3 hours 34 minutes', 'in 1 minute', 'in 1 hour', '', '']);
});

it('finds a cron by its name, its schedule and its agent, with every word', () => {
  const texts = ['Morning brief', 'Weekdays at 08:00', 'Atlas'];
  expect(['weekdays', 'ATLAS brief', '08:00', 'forge', 'brief forge'].map((search) => matchesSearch(search, texts))).toEqual([true, true, true, false, false]);
});

describe('up next', () => {
  it('lists the next runs of the crons that are on, with how often', () => {
    const jobs = [
      job('Report', { nextRunAtMs: at('2026-11-30T09:00') }, { schedule: { kind: 'cron', expr: '0 9 * * 1' } }),
      job('Brief', { nextRunAtMs: at('2026-11-24T08:00') }, { schedule: { kind: 'cron', expr: '0 8 * * 1-5' } }),
      job('Triage', next),
      job('Off', next, { enabled: false }),
      job('Late', { nextRunAtMs: at('2026-11-23T10:00') }),
      job('Never'),
    ];
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(upNext(jobs, NOW, zone).map(({ when, name, often }) => [when, name, often])).toEqual([
      ['10:45', 'Triage', 'every 30 minutes'], ['Tue 08:00', 'Brief', 'weekdays'], ['30 Nov', 'Report', 'Mondays'],
    ]);
    expect(nextRunOf(jobs[3])).toBeUndefined();
  });
});
