import { describe, expect, it } from 'vitest';
import { composeSinceLine, sinceSentence, type SinceInput } from './sinceLine';
import type { AttentionItem } from './types';

const at = (hour: number, minute = 0) => new Date(2026, 10, 28, hour, minute).getTime();
const NOW = at(21, 10);
const LOOK = at(18, 40);
const names: Record<string, string> = { linus: 'Linus', kim: 'Kim' };

function item(id: string, kind: AttentionItem['kind'], updatedAt: number, overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: `x:${id}:${kind}`,
    source: kind === 'cron-failed' || kind === 'cron-recovered' ? 'crons' : 'tasks',
    sourceId: id,
    kind,
    section: 'decide',
    title: id,
    ownerId: 'linus',
    updatedAt,
    priority: 'normal',
    freshness: 'live',
    open: null,
    detail: {},
    ...overrides,
  };
}

function compose(overrides: Partial<SinceInput> = {}) {
  return composeSinceLine({
    lastLook: LOOK,
    now: NOW,
    waiting: [],
    failing: [],
    done: [],
    nameOf: (id) => names[id] ?? id,
    ...overrides,
  });
}

describe('composeSinceLine', () => {
  it('says what changed since the last look in one deterministic sentence', () => {
    const line = compose({
      waiting: [
        item('r1', 'review', at(19)), item('r2', 'review', at(19, 30)), item('r3', 'review', at(20)), item('r4', 'review', at(20, 30)),
        item('old', 'review', at(17)),
        item('q', 'ask', at(20), { ownerId: 'kim' }),
      ],
      failing: [item('location-watch', 'cron-failed', at(19, 5))],
      done: [item('t1', 'task-finished', at(19)), item('t2', 'task-finished', at(20))],
    })!;
    expect(sinceSentence(line)).toBe('Since 18:40: Linus sent 4 reviews, Kim asked a question, location-watch started failing, 2 tasks done.');
    expect(line.clauses[0].ids).toEqual(['tasks:r1', 'tasks:r2', 'tasks:r3', 'tasks:r4']);
    expect(line.clauses[2]).toMatchObject({ lane: 'failing', ids: ['crons:location-watch'] });
    // The same board makes the same sentence.
    expect(sinceSentence(compose({ waiting: [item('r1', 'review', at(19))] })!)).toBe('Since 18:40: Linus sent a review.');
  });

  it('names the weekday when the last look was on another day', () => {
    const line = compose({ lastLook: at(18, 40) - 24 * 3_600_000, waiting: [item('r1', 'review', at(9))] })!;
    expect(line.lead).toBe('Since Fri 18:40');
  });

  it('is judged once, when the look began: the clock running on does not bring it in mid-look', () => {
    const lastLook = NOW - 20 * 60_000;
    expect(compose({ lastLook, lookStart: NOW, now: NOW + 15 * 60_000, waiting: [item('r1', 'review', NOW)] })).toBeNull();
  });

  it('says nothing after a short absence, a first visit, or when nothing changed', () => {
    const waiting = [item('r1', 'review', at(21))];
    expect(compose({ waiting, lastLook: NOW - 29 * 60_000 })).toBeNull();
    expect(compose({ waiting, lastLook: null })).toBeNull();
    expect(compose({ waiting: [item('old', 'review', at(17))] })).toBeNull();
  });

  it('counts many failures together and names recovered crons', () => {
    const line = compose({
      failing: ['a', 'b', 'c'].map((id) => item(id, 'cron-failed', at(19))),
      done: [item('morning-brief', 'cron-recovered', at(20))],
    })!;
    expect(sinceSentence(line)).toBe('Since 18:40: 3 things started failing, morning-brief recovered.');
  });
});
