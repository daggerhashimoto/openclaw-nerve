import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '../types';
import { buildTurns, runningTurn, turnAsMarkdown, turnTitle, unheadedTurn, type Turn } from './turns';

let clock = 0;
const at = (minute: number, day = 20) => new Date(2026, 4, day, 10, minute);
const row = (role: ChatMsg['role'], rawText: string, more: Partial<ChatMsg> = {}): ChatMsg => {
  clock += 1;
  return { msgId: `h-${clock}`, role, rawText, html: '', timestamp: at(clock % 60), ...more };
};
const ask = (text: string, more: Partial<ChatMsg> = {}) => row('user', text, more);
const reply = (text: string, more: Partial<ChatMsg> = {}) => row('assistant', text, more);
const call = (name = 'read', more: Partial<ChatMsg> = {}) => row('tool', `**tool:** \`${name}\`\n\`\`\`json\n{}\n\`\`\``, more);
const shape = (turns: readonly Turn[]) => turns.map((turn) => [turn.head, ...turn.parts.map((part) => part.kind)]);

describe('buildTurns', () => {
  it('begins a turn with every prompt and puts the work before the answer it led to', () => {
    const turns = buildTurns([ask('one'), call(), reply('hmm', { intermediate: true }), call(), reply('done'), ask('two'), reply('yes')]);
    expect(shape(turns)).toEqual([['prompt', 'work', 'answer'], ['prompt', 'answer']]);
    expect(turns[0].parts[0]).toMatchObject({ rows: [{ role: 'tool' }, { intermediate: true }, { role: 'tool' }] });
  });

  it('gives an agent that answers twice two pieces of work, one above each answer', () => {
    const turns = buildTurns([ask('build'), call(), reply('Started.', { terminalRunId: 'r1' }), call(), reply('Built.', { terminalRunId: 'r2' })]);
    expect(shape(turns)).toEqual([['prompt', 'work', 'answer', 'work', 'answer']]);
  });

  it('measures from the prompt to the first answer only', () => {
    const turns = buildTurns([
      ask('go', { timestamp: at(0) }), call('read', { timestamp: at(1) }), reply('a', { timestamp: at(2) }),
      call('read', { timestamp: at(3) }), reply('b', { timestamp: at(4) }),
      ask('and now?', { timestamp: at(5) }), reply('c', { timestamp: at(6) }),
    ]);
    expect(turns[0].parts.map((part) => 'elapsed' in part && part.elapsed)).toEqual([120_000, null, null, null]);
    expect(turns[1].parts[0]).toMatchObject({ kind: 'answer', elapsed: 60_000 });
  });

  it('says no time when the clocks disagree', () => {
    const [turn] = buildTurns([ask('go', { timestamp: at(5) }), call(), reply('a', { timestamp: at(4) })]);
    expect(turn.parts[0]).toMatchObject({ elapsed: null });
  });

  it('lets another agent and a cron head a turn, and shows only the task a cron asked', () => {
    const turns = buildTurns([
      reply('Please check the page.', { delivered: true, agentMessage: { direction: 'received', sessionKey: 'agent:one:main' } }),
      reply('Checked.'),
      ask('[cron:abc-1 Morning check] Look at the inbox.\nCurrent time: Monday, May 20, 2026\nReference UTC: x\n\nUse the message tool.'),
    ]);
    expect(shape(turns)).toEqual([['agent', 'answer'], ['cron']]);
    expect(turnTitle(turns[1])).toBe('Look at the inbox.');
  });

  it('puts a steered message into the reply in progress, and heads a turn with it when nobody knows', () => {
    const rows = [ask('go'), call(), ask('use the other one', { tempId: 'key-1' }), call(), reply('done', { terminalRunId: 'r' })];
    expect(shape(buildTurns(rows, { steered: new Set(['key-1']) }))).toEqual([['prompt', 'work', 'answer']]);
    expect(shape(buildTurns(rows))).toEqual([['prompt', 'work'], ['prompt', 'work', 'answer']]);
    const recorded = rows.map((entry) => (entry.tempId ? { ...entry, tempId: undefined, idempotencyKey: 'key-1:user' } : entry));
    expect(shape(buildTurns(recorded, { steered: new Set(['key-1']) }))).toEqual([['prompt', 'work', 'answer']]);
  });

  it('keeps what a run writes in its own turn when a message was sent meanwhile', () => {
    const waiting = ask('and then?', { midRun: true });
    const before = [ask('go'), call(), waiting];
    expect(runningTurn(buildTurns(before))?.ask?.rawText).toBe('go');
    const after = [...before, reply('done', { liveFinal: { runId: 'r1' } })];
    const turns = buildTurns(after);
    expect(shape(turns)).toEqual([['prompt', 'work', 'answer'], ['prompt']]);
    expect(runningTurn(turns)?.ask).toBe(waiting);
    expect(shape(buildTurns([...after, call()]))).toEqual([['prompt', 'work', 'answer'], ['prompt', 'work']]);
  });

  it('notes a stop with the run it stopped, also when a waiting message went in at once', () => {
    const turns = buildTurns([ask('go'), call(), ask('and then?'), row('system', 'You stopped it', { stopped: 'you' }), call(), reply('done')]);
    expect(shape(turns)).toEqual([['prompt', 'work'], ['prompt', 'work', 'answer']]);
    expect(turns[0].rows.at(-1)?.stopped).toBe('you');
    // Stopped before it did anything: its own turn says so
    const early = buildTurns([ask('go'), reply('done'), ask('again'), row('system', 'You stopped it', { stopped: 'you' })]);
    expect(early[1].rows.at(-1)?.stopped).toBe('you');
  });

  it('gives a run that belongs to no turn one of its own', () => {
    expect(unheadedTurn([], 5_000)).toMatchObject({ ask: null, parts: [], at: new Date(5_000) });
    const answered = buildTurns([ask('go'), reply('done')]);
    const end = answered[0].rows[1].timestamp.getTime();
    // Words on the way are part of the run that goes on; a run that began later has nothing to do with them
    expect(unheadedTurn(answered, end - 1)).toBeNull();
    expect(unheadedTurn(answered, end + 1)).not.toBeNull();
    expect(unheadedTurn(buildTurns([ask('go')]), end + 1_000)).toBeNull();
  });

  it('goes on to the next message once the run before it was stopped', () => {
    const turns = buildTurns([ask('go'), call(), row('system', 'You stopped it', { stopped: 'you' }), ask('again', { midRun: true }), call()]);
    expect(shape(turns)).toEqual([['prompt', 'work'], ['prompt', 'work']]);
  });

  it('begins a turn nobody asked for with a message that came by itself', () => {
    const turns = buildTurns([ask('go'), reply('ok', { terminalRunId: 'r' }), reply('Report.', { delivered: true, delivery: { from: 'subagent' } })]);
    expect(shape(turns)).toEqual([['prompt', 'answer'], ['delivered', 'answer']]);
    expect(turns[1].ask).toBeNull();
  });

  it('counts a post on the way as an answer of the run it came in', () => {
    const post = (more = {}) => reply('Halfway.', { delivered: true, delivery: { from: 'post' }, ...more });
    expect(shape(buildTurns([ask('go'), call(), post(), call(), reply('Done.', { terminalRunId: 'r' })])))
      .toEqual([['prompt', 'work', 'answer', 'work', 'answer']]);
    expect(shape(buildTurns([ask('go'), reply('Done.', { terminalRunId: 'r' }), post()]))).toEqual([['prompt', 'answer'], ['delivered', 'answer']]);
  });

  it('heads a turn with an answered question, and says an unanswered one in a line', () => {
    const summary = (status: 'answered' | 'expired' | 'cancelled') => row('system', '', {
      questionSummary: { id: status, questions: [{ questionId: 'q', header: '', question: 'Which one?', options: [] }], createdAtMs: 0, expiresAtMs: 0, status },
    });
    expect(shape(buildTurns([ask('go'), call(), summary('answered'), reply('ok')]))).toEqual([['prompt', 'work'], ['answered', 'answer']]);
    expect(shape(buildTurns([ask('go'), call(), summary('expired'), summary('cancelled'), reply('ok')]))).toEqual([['prompt', 'work', 'line', 'line', 'answer']]);
  });

  it('stands event lines that came with a prompt under it', () => {
    const when = at(30);
    const turns = buildTurns([
      ask('one'), reply('ok'), row('event', 'System: [x] hook', { timestamp: when }), ask('two', { timestamp: when }), row('event', 'later'),
    ]);
    expect(shape(turns)).toEqual([['prompt', 'answer'], ['prompt', 'line', 'line']]);
  });

  it('lets a notice set the agent to work without an ask, and keeps notices in a row together', () => {
    const notice = () => row('user', 'A background task "x" just completed', { isSystemNotification: true, systemLabel: 'x: completed' });
    expect(shape(buildTurns([ask('go'), reply('ok'), notice(), notice(), call(), reply('Seen.')]))).toEqual([['prompt', 'answer'], ['notice', 'line', 'line', 'work', 'answer']]);
  });

  it('starts anew when an agent goes on by itself on another day', () => {
    const turns = buildTurns([
      ask('go', { timestamp: at(1, 20) }), reply('ok', { timestamp: at(2, 20) }), call('read', { timestamp: at(1, 21) }), reply('News.', { timestamp: at(2, 21) }),
    ]);
    expect(shape(turns)).toEqual([['prompt', 'answer'], ['none', 'work', 'answer']]);
    expect(turns.map((turn) => turn.day)).toEqual(['2026-05-20', '2026-05-21']);
  });

  it('never draws an empty reply', () => {
    expect(shape(buildTurns([ask('go'), reply('  '), reply('ok')]))).toEqual([['prompt', 'answer']]);
  });

  it('hands back the same turn while its rows are the same', () => {
    const rows = [ask('one'), reply('a'), ask('two')];
    const first = buildTurns(rows);
    expect(buildTurns([...rows], { previous: first })).toBe(first);
    const next = buildTurns([...rows, reply('b')], { previous: first });
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
    const older = buildTurns([ask('zero'), ...rows], { previous: first });
    expect(older[1]).toBe(first[0]);
  });

  it('keeps every key apart', () => {
    const twice = [ask('a', { tempId: 'same' }), ask('b', { tempId: 'same' })];
    expect(new Set(buildTurns(twice).map((turn) => turn.key)).size).toBe(2);
  });
});

describe('turnAsMarkdown', () => {
  it('gives a chart as it was written, and not as it is drawn', () => {
    const chart = 'Here:\n\n```bars\n{"items":[{"label":"a","value":1}]}\n```';
    expect(turnAsMarkdown(buildTurns([ask('go'), reply(chart)])[0])).toBe(chart);
  });

  it('gives the answers without the steps', () => {
    const [turn] = buildTurns([ask('go'), call(), reply('**One**'), call(), reply('- two')]);
    expect(turnAsMarkdown(turn)).toBe('**One**\n\n- two');
  });

  it('gives what was asked while there is no answer', () => {
    expect(turnAsMarkdown(buildTurns([ask('[voice] Call me', { isVoice: true })])[0])).toBe('Call me');
  });
});
