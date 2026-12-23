import { describe, expect, it } from 'vitest';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import type { ChatMsg } from '../types';
import { toolCallText } from '../operations/loadHistory';
import { decisionsFor, diamondsOf, isRunning, sentenceOf, stepsOf, subjectOf, withLiveCalls, withOpenEnds } from './steps';

const row = (more: Partial<ChatMsg>): ChatMsg => ({ msgId: 'h-1', role: 'tool', rawText: '', html: '', timestamp: new Date(1000), ...more });
const read = (path: string, more: Partial<ChatMsg> = {}) => row({ rawText: toolCallText('read', { path }), html: `reading ${path}`, ...more });
const entry = (id: string, more: Partial<ActivityLogEntry> = {}): ActivityLogEntry => ({
  id, toolName: 'read', description: 'reading a.ts', explanation: 'Reading a.ts', startedAt: 2000, phase: 'running', input: { path: 'a.ts' }, ...more,
});

describe('stepsOf', () => {
  it('makes one step of every call in a group, and keeps them for the same row', () => {
    const group = row({ toolGroup: [
      { html: '', rawText: toolCallText('read', { path: 'a.ts' }), preview: 'reading a.ts', callId: 'c1' },
      { html: '', rawText: toolCallText('exec', { command: 'make' }), preview: 'exec: make', result: 'no rule', error: true, callId: 'c2' },
    ] });
    const steps = stepsOf([group]);
    expect(steps.map(({ key, callId, failed }) => ({ key, callId, failed }))).toEqual([
      { key: 'h-1', callId: 'c1', failed: false }, { key: 'h-1#1', callId: 'c2', failed: true },
    ]);
    expect(stepsOf([group])[1]).toBe(steps[1]);
  });

  it('tells thinking, narration, a message put in and a stop apart', () => {
    const kinds = stepsOf([
      row({ role: 'assistant', isThinking: true }), row({ role: 'assistant', intermediate: true }), row({ role: 'user', rawText: 'wait' }),
      row({ role: 'system', stopped: 'you' }), row({ agentMessage: { direction: 'sent', text: 'hi' } }),
    ]).map((step) => step.kind);
    expect(kinds).toEqual(['thought', 'said', 'added', 'stopped', 'sent']);
  });
});

describe('withLiveCalls', () => {
  it('adds only the calls history does not hold yet', () => {
    const steps = withLiveCalls(stepsOf([read('a.ts', { callId: 'c1', toolResult: 'x' })]), [entry('c1', { phase: 'completed', completedAt: 3000 }), entry('c2')]);
    expect(steps.map((step) => step.callId)).toEqual(['c1', 'c2']);
    expect(steps.map(isRunning)).toEqual([false, true]);
  });

  it('shows a recorded call as running until its result is in', () => {
    const steps = withLiveCalls(stepsOf([read('a.ts', { callId: 'c1' })]), [entry('c1')]);
    expect(steps).toHaveLength(1);
    expect(isRunning(steps[0])).toBe(true);
    expect(steps[0].key).toBe('h-1');
  });

  it('does not take a call that is out for an older one with the same number', () => {
    const steps = withLiveCalls(stepsOf([read('a.ts', { callId: '1', toolResult: 'x' })]), [entry('1')]);
    expect(steps.map(isRunning)).toEqual([false, true]);
    // Frames were lost while it ran, so its result is news and not another call's
    expect(withLiveCalls(stepsOf([read('a.ts', { callId: '1', toolResult: 'x' })]), [entry('1', { unconfirmed: true })])).toHaveLength(1);
  });

  it('knows a call without an id by its words, once', () => {
    const steps = withLiveCalls(stepsOf([read('a.ts')]), [entry('x', { phase: 'completed' }), entry('y', { phase: 'completed' })]);
    expect(steps).toHaveLength(2);
  });

  it('keeps the steps as they are when nothing runs', () => {
    const steps = stepsOf([read('a.ts')]);
    expect(withLiveCalls(steps, [])).toBe(steps);
  });
});

describe('words', () => {
  it('leaves the upkeep of a plan out of the sentence', () => {
    const plan = row({ rawText: toolCallText('progress_card', { plan: [] }) });
    expect(sentenceOf(stepsOf([plan, read('src/a.ts'), plan])).text).toBe('Read a.ts');
    expect(sentenceOf(stepsOf([plan])).text).toBe('Updated its plan');
  });

  it('says that it thought when it did nothing else', () => {
    expect(sentenceOf(stepsOf([row({ role: 'assistant', isThinking: true, thinkingDurationMs: 12_000 })])).text).toBe('Thought for 12 seconds');
    expect(sentenceOf(stepsOf([row({ role: 'assistant', isThinking: true })])).text).toBe('Thought');
  });

  it('draws at most five diamonds, a failure always among them', () => {
    const many = Array.from({ length: 40 }, (_, i) => read(`f${i}.ts`, { msgId: `h-${i}`, toolError: i === 39 }));
    expect(diamondsOf(stepsOf(many))).toEqual(['done', 'done', 'done', 'done', 'failed']);
    expect(diamondsOf(stepsOf(many.slice(0, 3)))).toEqual(['done', 'done', 'done']);
  });

  it('names the whole subject of a step', () => {
    const subject = (name: string, input: Record<string, unknown>, preview = '') => subjectOf({ call: { name, input }, preview });
    expect(subject('read', { path: 'src/api/a.ts' })).toBe('src/api/a.ts');
    expect(subject('exec', { command: 'npm test -- a' })).toBe('npm test -- a');
    expect(subject('web_fetch', { url: 'https://example.com/docs/' })).toBe('example.com/docs');
    expect(subject('memory_search', {}, 'memory_search: limits')).toBe('limits');
  });
});

describe('the decision on a command', () => {
  const ran = (id: string, at: number, command = 'git push') => row({ msgId: id, rawText: toolCallText('exec', { command }), timestamp: new Date(at) });
  const MIN = 60_000;

  it('belongs to the call that asked for it, also when the same command is asked for again', () => {
    const steps = stepsOf([ran('h-1', MIN), ran('h-2', 5 * MIN)]);
    const denied = { command: 'git push', at: MIN + 500, state: 'denied' as const };
    expect(decisionsFor(steps, [denied, { command: 'git push', at: 5 * MIN + 500, state: 'waiting' }])).toEqual(new Map([['h-1', 'denied'], ['h-2', 'waiting']]));
    // Allowed the second time: nothing is said of that step, and the no stays where it was said
    expect(decisionsFor(steps, [denied, { command: 'git push', at: 5 * MIN + 500, state: 'over' }])).toEqual(new Map([['h-1', 'denied']]));
    // Run again without asking
    expect(decisionsFor(steps.slice(1), [denied]).size).toBe(0);
  });

  it('goes to the newest call of a command that waits, whatever the clocks say', () => {
    expect(decisionsFor(stepsOf([ran('h-1', 9 * MIN)]), [{ command: 'git push', at: MIN, state: 'waiting' }])).toEqual(new Map([['h-1', 'waiting']]));
    expect(decisionsFor(stepsOf([ran('h-1', 9 * MIN)]), [{ command: 'git push', at: MIN, state: 'denied' }]).size).toBe(0);
  });
});

describe('calls that never came back', () => {
  const ends = (rows: ChatMsg[], followed = false) => withOpenEnds(stepsOf(rows), followed).map((step) => step.call?.end);

  it('are the last ones of work without an answer', () => {
    const rows = [read('a.ts', { msgId: 'h-1' }), read('b.ts', { msgId: 'h-2', toolResult: 'x' }), read('c.ts', { msgId: 'h-3' }), read('d.ts', { msgId: 'h-4' })];
    expect(ends(rows)).toEqual([undefined, undefined, 'open', 'open']);
    expect(ends(rows, true)).toEqual([undefined, undefined, undefined, undefined]);
    expect(ends([...rows, row({ msgId: 'h-5', role: 'system', stopped: 'you' })]).slice(2, 4)).toEqual(['open', 'open']);
    expect(ends([...rows, row({ msgId: 'h-5', role: 'assistant', intermediate: true })]).slice(2, 4)).toEqual([undefined, undefined]);
  });

  it('are none of those that came back without a word', () => {
    expect(ends([read('a.ts', { toolCameBack: true })])).toEqual([undefined]);
    const [step] = withLiveCalls(stepsOf([read('a.ts', { callId: 'c1' })]), [entry('c1', { phase: 'completed' })]);
    expect(withOpenEnds([step], false)[0].call?.end).toBeUndefined();
  });
});

it('means the latest call when an id comes again', () => {
  const steps = stepsOf([read('a.ts', { msgId: 'h-1', callId: 'exec:0', toolResult: 'x' }), read('a.ts', { msgId: 'h-2', callId: 'exec:0' })]);
  expect(withLiveCalls(steps, [entry('exec:0')]).map(isRunning)).toEqual([false, true]);
  expect(withLiveCalls(steps, [entry('exec:0', { phase: 'completed' })])).toHaveLength(2);
});
