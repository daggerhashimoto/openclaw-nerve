import { describe, expect, it } from 'vitest';
import type { AttentionItem, AttentionKind } from '../types';
import { goneWords, keyStateOf, largeType, leadHead, leadTitle, rowWords, saidOf, whoWorks } from './deskWords';

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();

function item(kind: AttentionKind, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: 'k', source: 'tasks', sourceId: 'k', kind, section: 'decide', title: 'Retry fix', updatedAt: at(14, 50), priority: 'normal',
    freshness: 'live', open: null, detail: {}, ...over,
  };
}

describe('the two lines of a row', () => {
  it('say who wants what, and the second line is what it rests on', () => {
    const command = item('approval', { title: 'npm run deploy', detail: { command: 'npm run deploy', warning: ' It replaces what is there. ' } });
    expect(rowWords(command, 'Forge', NOW)).toEqual({ title: 'Forge wants to run a command', line: 'npm run deploy', mono: true, warning: 'It replaces what is there.' });
    expect(rowWords(item('review', { detail: { evidence: 'Fake timers now. Passes 20 runs.' } }), 'Forge', NOW)).toEqual({ title: 'Retry fix is ready to review', line: 'Fake timers now.' });
    expect(rowWords(item('proposal'), 'Scout', NOW)).toEqual({ title: 'Scout proposes Retry fix', line: 'A new task' });
    expect(rowWords(item('proposal', { detail: { proposalChange: 'Raises its priority', changes: ['Priority low to high'] } }), 'Scout', NOW))
      .toEqual({ title: 'Scout proposes a change to Retry fix', line: 'Priority low to high' });
    expect(rowWords(item('ask', { detail: { ask: 'Ship it?' } }), 'Scout', NOW)).toEqual({ title: 'Scout has a question', line: 'Ship it?' });
    expect(rowWords(item('ask', { detail: { ask: 'Ship it?', chatName: 'Launch' } }), undefined, NOW).title).toBe('An agent has a question in Launch');
  });

  it('of a failure say when, why and when it runs next', () => {
    const cron = item('cron-failed', { title: 'Inbox triage', updatedAt: at(14, 15), detail: { error: 'It timed out', nextRun: at(15, 45) } });
    expect(rowWords(cron, 'Atlas', NOW)).toEqual({ title: 'Inbox triage failed at 14:15', line: 'It timed out. Next run at 15:45.' });
    const saturday = item('task-failed', { updatedAt: new Date(2026, 10, 26, 7, 57).getTime(), detail: { error: 'Exit code 1' } });
    expect(rowWords(saturday, 'Forge', NOW)).toMatchObject({ title: 'Retry fix failed on Thu at 07:57', line: 'Exit code 1.' });
  });
});

describe('the large form', () => {
  it('has who asks and where, and one line', () => {
    const ask = item('ask', { detail: { ask: 'Which database?', sessionName: 'Compare databases' } });
    expect(leadHead(ask, 'Scout')).toEqual({ who: 'Scout asks', where: 'in Compare databases' });
    expect(leadTitle(ask, 'Scout', NOW)).toBe('Which database?');
    // The agent's own chat bears its name, which stands there already
    expect(leadHead(item('ask', { detail: { sessionName: 'Scout' } }), 'Scout')).toEqual({ who: 'Scout asks', where: undefined });
    expect(leadTitle(item('approval', { title: 'npm test' }), 'Forge', NOW)).toBe('Forge wants to run a command');
    expect(leadHead(item('review'), undefined).who).toBe('Review');
  });

  it('steps down in size as the line grows', () => {
    expect([40, 90, 91, 180, 181].map((n) => largeType('x'.repeat(n)))).toEqual(['type-display', 'type-display', 'type-heading', 'type-heading', 'type-question']);
  });
});

describe('the line an answered row leaves', () => {
  const said = (kind: AttentionKind, action: Parameters<typeof saidOf>[0]['action'], over: Partial<AttentionItem> = {}) => {
    const { strong, rest } = saidOf({ action, item: item(kind, over) }, 'Forge', NOW);
    return `${strong} ${rest}`;
  };

  it('says what was done and what comes of it', () => {
    const command = { title: 'npm test', detail: { command: 'npm test' } };
    expect(said('approval', 'allow-once', command)).toBe('Allowed once. Forge can run npm test.');
    // A command that is not in view whole is not named by its first words
    expect(said('approval', 'allow-once', { title: 'npm', detail: { command: 'npm run a && npm run b' } })).toBe('Allowed once. Forge can run the command.');
    expect(said('approval', 'deny', command)).toBe('Denied. Forge does not run the command.');
    expect(said('review', 'approve')).toBe('Approved. Retry fix is done.');
    expect(said('review', 'request-changes')).toBe('Sent back. Forge gets your note and goes on with Retry fix.');
    expect(said('proposal', 'approve-proposal')).toBe('Approved. Retry fix goes on the board.');
    expect(said('proposal', 'reject-proposal')).toBe('Rejected. Retry fix does not go on the board.');
    expect(said('proposal', 'reject-proposal', { detail: { proposalChange: 'Raises its priority' } })).toBe('Rejected. Retry fix stays as it is.');
    expect(said('ask', 'answer-question')).toBe('Answer sent. Forge can go on.');
  });

  it('of a group is its receipt, and of what ended elsewhere says so', () => {
    expect(saidOf({ action: 'approve', item: item('review'), batch: { members: [], who: 'Forge' }, receipt: 'Approved 3 from Forge' }, 'Forge', NOW)).toEqual({ strong: 'Approved 3 from Forge.' });
    expect(goneWords('Retry fix')).toEqual({ strong: 'Settled elsewhere.', rest: 'Retry fix' });
  });
});

describe('who works', () => {
  it('names up to three', () => {
    expect(whoWorks([])).toBe('Nobody is at work.');
    expect(whoWorks(['Forge', 'Forge'])).toBe('Forge has work.');
    expect(whoWorks(['Forge', 'Atlas'])).toBe('Forge and Atlas both have work.');
    expect(whoWorks(['Forge', 'Atlas', 'Scout'])).toBe('Forge, Atlas and Scout all have work.');
  });
});

describe('the color of a key', () => {
  it('is orange for what waits, red for what failed, blue for what works', () => {
    const states = (['approval', 'ask', 'review', 'proposal', 'task-failed', 'cron-failed', 'session-failed', 'task-running', 'gone-quiet', 'task-finished'] as const).map((kind) => keyStateOf({ kind }));
    expect(states).toEqual(['operator', 'operator', 'operator', 'operator', 'error', 'error', 'error', 'live', 'off', 'off']);
  });
});
