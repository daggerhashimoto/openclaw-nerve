import { describe, expect, it } from 'vitest';
import type { CronRunEntry } from '../cronReceipts';
import { firstSentence, runKind, runLine, runSteps, runText, usualTime, wasStartedHere, type StepContext } from './cronRun';

const at = (time: string) => new Date(`2026-11-23T${time}`).getTime();
const run = (more: Partial<CronRunEntry> = {}): CronRunEntry => ({ at: at('08:01:08'), runAtMs: at('08:00'), durationMs: 68_000, status: 'ok', deliveryStatus: 'not-requested', ...more });
const context: StepContext = { agent: 'Atlas', destination: { by: 'nobody' }, timeoutSeconds: 300 };
const words = (entry: CronRunEntry, more: Partial<StepContext> = {}) => runSteps(entry, { ...context, ...more }).map(({ state, words: said, time }) => [state, said, time].filter(Boolean).join(' | '));

describe('what a run is', () => {
  it.each<[string, Partial<CronRunEntry>]>([
    ['failed', { status: 'error' }],
    ['failed', { status: 'timeout', result: { outcome: 'done' } }],
    ['skipped', { status: 'skipped' }],
    ['needs', { result: { outcome: 'needs_attention' } }],
    ['needs', { result: { outcome: 'blocked' } }],
    ['lost', { deliveryStatus: 'not-delivered' }],
    ['quiet', { result: { outcome: 'no_change' } }],
    // A reason not to send is no failure to send
    ['ran', { deliveryStatus: 'not-delivered', delivered: false, deliverySuppressionReason: 'silent' }],
    ['ran', { deliveryStatus: undefined }],
    ['record', { manual: true, action: 'spawned', status: 'unknown' }],
  ])('%s for %j', (kind, more) => expect(runKind(run(more))).toBe(kind));
});

describe('what came out, in a line', () => {
  it.each<[string, Partial<CronRunEntry>]>([
    ['Three things for today', { summary: 'Three things for today\n\nPlanning at 09:00.' }],
    ['Two things for Thursday, not delivered', { summary: 'Two things for Thursday', deliveryStatus: 'not-delivered' }],
    ['The mail server did not answer', { status: 'error', error: 'The mail server did not answer. No mail was changed.', summary: 'x' }],
    ['The signing key asks for its password', { result: { outcome: 'needs_attention', summary: 'The signing key asks for its password.' }, summary: 'Long text' }],
    ['Finished', { summary: 'NO_REPLY' }],
    ['Failed, without a reason', { status: 'error' }],
    ['Skipped', { status: 'skipped', error: 'The gateway was restarting.' }],
    ['Nothing changed', { result: { outcome: 'no_change' } }],
  ])('%s', (line, more) => expect(runLine(run(more))).toBe(line));

  it('reads Markdown as people do, and stops after the first sentence', () => {
    expect(firstSentence('```\n## **Launch** report\nmore')).toBe('Launch report');
    expect(firstSentence('- [x] See [the notes](notes/a.md) and `b.ts`. Then rest.')).toBe('See the notes and b.ts');
    expect(firstSentence('Version 1.7.0 is out e.g. today. Next.')).toBe('Version 1.7.0 is out e.g. today');
    expect(firstSentence('snake_case_name stays, 2 * 3 * 4 too')).toBe('snake_case_name stays, 2 * 3 * 4 too');
  });
});

describe('the whole text', () => {
  it('leaves out the line that its row shows', () => {
    expect(runText(run({ summary: 'Three things for today\n\nPlanning at 09:00.' }))).toBe('Planning at 09:00.');
    expect(runText(run({ summary: 'No new mail' }))).toBe('');
  });

  it('keeps all of a longer first line, a whole error, and both texts of a report', () => {
    expect(runText(run({ summary: 'One is done. Two is not.' }))).toBe('One is done. Two is not.');
    expect(runText(run({ status: 'error', error: 'It broke. In line 4.', summary: 'Partly done' }))).toBe('It broke. In line 4.\n\nPartly done');
    expect(runText(run({ result: { outcome: 'done', summary: 'Short.' }, summary: 'The long one.' }))).toBe('The long one.');
  });
});

describe('the steps of a run', () => {
  it('names who said it', () => {
    expect(words(run({ result: { outcome: 'needs_attention' } }))).toEqual([
      'done | Started | 08:00', 'done | Atlas finished without errors | 1m 08s', 'needs | Atlas says it needs you', 'stopped | The result stayed in Nerve',
    ]);
    expect(words(run({ result: { outcome: 'no_change' } }))).toEqual([
      'done | Started | 08:00', 'done | Atlas finished without errors | 1m 08s', 'done | Atlas says nothing changed', 'stopped | Nothing changed, so nothing was sent',
    ]);
  });

  it('says started by you only for a run of this window', () => {
    expect(words(run(), { startedHere: true })[0]).toBe('done | You started it | 08:00');
  });

  it('tells a time limit from an error', () => {
    const failed = run({ status: 'error', error: 'x', durationMs: 30_000 });
    expect(words(failed, { timeoutSeconds: 30 })).toEqual(['done | Started | 08:00', 'failed | Stopped after 30 seconds, its time limit | 30s', 'stopped | No result, so nothing was sent']);
    expect(words(failed)[1]).toBe('failed | Stopped after 30 seconds, with an error | 30s');
    expect(words(run({ status: 'timeout', durationMs: undefined }))[1]).toBe('failed | Stopped, its time limit');
  });

  it('says where a result went, and that an agent was only asked to send it', () => {
    const sent = { destination: { by: 'gateway' as const, to: '#daily on Slack' } };
    const asked = { destination: { by: 'agent' as const, to: '#daily on Slack' } };
    expect(words(run({ deliveryStatus: 'delivered' }), sent).at(-1)).toBe('done | Delivered to #daily on Slack | 08:01');
    expect(words(run({ deliveryStatus: 'not-delivered', deliveryError: 'Slack did not take it.' }), sent).at(-1)).toBe('failed | Not delivered to #daily on Slack. Slack did not take it');
    expect(words(run(), asked).at(-1)).toBe('stopped | Atlas was asked to send it to #daily on Slack');
    expect(words(run({ delivered: true, deliveryStatus: undefined }), asked).at(-1)).toBe('done | Delivered to #daily on Slack | 08:01');
    expect(words(run({ deliveryStatus: 'not-delivered', deliverySuppressionReason: 'silent' }), sent).at(-1)).toBe('stopped | There was nothing to say, so nothing was sent');
    // Nothing is known about its delivery, so nothing is said
    expect(words(run({ deliveryStatus: undefined }), sent)).toHaveLength(2);
  });

  it('says why a run was skipped, and what an old record lacks', () => {
    expect(words(run({ status: 'skipped', error: 'The gateway was restarting.' }))).toEqual(['stopped | The gateway was restarting | 08:00']);
    expect(words(run({ manual: true, status: 'unknown' }))).toEqual(['done | Started | 08:00', 'stopped | How it ended was not recorded']);
  });

  it('keeps the check of a trigger, a status it does not know, and the gateway’s own verdict', () => {
    expect(words(run({ triggerFired: true, completionStatus: 'failed' }))).toEqual([
      'done | Started | 08:00', 'done | Its check found something to do', 'done | Atlas finished without errors | 1m 08s', 'stopped | The result stayed in Nerve', 'failed | The gateway counts the run as failed',
    ]);
    expect(words(run({ status: 'paused' }))[1]).toBe('stopped | The gateway says “paused” | 1m 08s');
  });

  it('posts a reminder, and runs a command without an agent', () => {
    expect(words(run(), { reminder: true })).toEqual(['done | Started | 08:00', "done | Posted in Atlas's main chat | 1m 08s"]);
    expect(words(run(), { noAgent: true })[1]).toBe('done | It finished without errors | 1m 08s');
  });
});

it('gives the usual time from five timed runs on', () => {
  const lengths = (...seconds: number[]) => seconds.map((s) => run({ durationMs: s * 1000 }));
  expect(usualTime(lengths(9, 7, 30, 6))).toBeNull();
  expect(usualTime(lengths(9, 0, 7, 30, 6, 8))).toBe(8000);
});

it('knows the run that was started here', () => {
  const started = { at: at('10:00') };
  expect(wasStartedHere({ startedAt: at('10:00:02') }, started)).toBe(true);
  expect(wasStartedHere({ startedAt: at('10:15') }, started)).toBe(false);
  expect(wasStartedHere({ startedAt: at('10:00:02') }, undefined)).toBe(false);
  expect(wasStartedHere({ startedAt: at('10:00:02'), runId: 'a' }, { ...started, runId: 'b' })).toBe(false);
  expect(wasStartedHere({ startedAt: at('11:00'), runId: 'a' }, { ...started, runId: 'a' })).toBe(true);
});
