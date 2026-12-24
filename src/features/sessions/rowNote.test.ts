import { describe, expect, it } from 'vitest';
import { foldedNote, rowNote, type RowSignals } from './rowNote';

const NOW = new Date(2026, 10, 23, 10, 26).getTime();
const at = (hours: number, minutes: number, day = 23) => new Date(2026, 10, day, hours, minutes).getTime();

const EVERYTHING: RowSignals = {
  failed: { at: at(10, 15) }, asks: true, approves: true, works: { since: at(10, 21) }, reviews: true, replied: true,
};

describe('rowNote', () => {
  it('shows the most urgent thing only, in one order', () => {
    const said: string[] = [];
    const signals = { ...EVERYTHING };
    for (const name of ['failed', 'asks', 'approves', 'works', 'reviews', 'replied'] as const) {
      said.push(rowNote(signals, NOW)?.words ?? '');
      delete signals[name];
    }
    expect(said).toEqual(['failed 10:15', 'asks you', 'to approve', 'working', 'to review', 'new reply']);
    expect(rowNote(signals, NOW)).toBeNull();
  });

  it('lights the lamp by who has to act', () => {
    expect(rowNote({ failed: {} }, NOW)?.lamp).toBe('error');
    expect(rowNote({ works: {} }, NOW)?.lamp).toBe('live');
    for (const signals of [{ asks: true }, { approves: true }, { reviews: true }, { replied: true }]) {
      expect(rowNote(signals, NOW)?.lamp).toBe('operator');
    }
  });

  it('says the date of a failure that is a week old or more, never a weekday that could be this week', () => {
    expect(rowNote({ failed: { at: at(10, 26, 3) } }, NOW)?.words).toBe('failed 3 Nov');
  });

  it('names no time that is not recorded, and the day when it was another one', () => {
    expect(rowNote({ failed: {} }, NOW)?.words).toBe('failed');
    expect(rowNote({ failed: { at: at(7, 57, 21) } }, NOW)?.words).toBe('failed Sat 07:57');
    expect(rowNote({ works: {} }, NOW)?.since).toBeUndefined();
    expect(rowNote({ works: { since: 5 } }, NOW)?.since).toBe(5);
  });
});

describe('foldedNote', () => {
  const reply = rowNote({ replied: true }, NOW);
  const asks = rowNote({ asks: true }, NOW);
  const works = rowNote({ works: {} }, NOW);

  it('counts the most urgent thing inside', () => {
    expect(foldedNote([reply, null, works, works])).toMatchObject({ words: '2 working', lamp: 'live' });
    expect(foldedNote([asks, reply])).toMatchObject({ words: '1 asks you', lamp: 'operator' });
    expect(foldedNote([asks, asks])?.words).toBe('2 ask you');
    expect(foldedNote([reply, reply, reply])?.words).toBe('3 new');
  });

  it('says nothing for chats at rest', () => {
    expect(foldedNote([null, null])).toBeNull();
  });
});
