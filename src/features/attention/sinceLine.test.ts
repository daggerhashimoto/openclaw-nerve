import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import { AWAY_MS, composeSinceLine, type SinceInput, type SinceLine } from './sinceLine';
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

function doneTask(id: string, completedAt: number | undefined, overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id,
    title: id,
    status: 'done',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: at(8),
    updatedAt: completedAt ?? at(8),
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...(completedAt !== undefined ? { completedAt } : {}),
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
    tasks: [],
    nameOf: (id) => names[id] ?? id,
    ...overrides,
  });
}

/** The line as it is read. */
function sinceSentence(line: SinceLine): string {
  return `${line.lead}: ${line.clauses.map((clause) => clause.text).join(', ')}.`;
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
      tasks: [doneTask('t1', at(19)), doneTask('t2', at(20))],
    })!;
    expect(sinceSentence(line)).toBe('Since 18:40: Linus sent 4 reviews, Kim asked a question, location-watch started failing, 2 tasks done.');
    expect(line.clauses[0].ids).toEqual(['tasks:r1', 'tasks:r2', 'tasks:r3', 'tasks:r4']);
    expect(line.clauses[2]).toMatchObject({ lane: 'failing', ids: ['crons:location-watch'] });
    // The tasks clause jumps to the tasks' own rows in Done today.
    expect(line.clauses[3]).toMatchObject({ lane: 'done', ids: ['tasks:t1', 'tasks:t2'] });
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

  it('counts tasks that reached done since the last look, as Done today times them', () => {
    const line = compose({
      tasks: [
        doneTask('closed-by-agent', at(19, 10)),
        // An older card without completedAt is timed by its result, then its newest note.
        doneTask('merge-watch', undefined, { resultAt: at(20, 30) }),
        doneTask('noted', undefined, { feedback: [{ at: at(20), by: 'agent:linus', note: 'Merged #12.' }] }),
        // Finished before the last look, still in review, and never timed: none of them count.
        doneTask('earlier', at(17)),
        doneTask('in-review', at(19), { status: 'review' }),
        doneTask('untimed', undefined),
      ],
    })!;
    expect(sinceSentence(line)).toBe('Since 18:40: 3 tasks done.');
    expect(line.clauses[0].ids).toEqual(['tasks:closed-by-agent', 'tasks:merge-watch', 'tasks:noted']);
  });

  it('does not count a task whose run finished but which has not reached done', () => {
    const line = compose({ done: [item('t1', 'task-finished', at(19))], tasks: [doneTask('t1', undefined, { status: 'in_progress' })] });
    expect(line).toBeNull();
  });

  it('counts only the tasks Done today lists: done after the last look and within the working day', () => {
    // Away since the evening before the last: a task finished then is past, and Done today does not list it.
    const line = compose({
      lastLook: at(18, 40) - 24 * 3_600_000,
      tasks: [doneTask('this-morning', at(9)), doneTask('last-evening', at(22) - 24 * 3_600_000), doneTask('before-four', at(3, 30))],
    })!;
    expect(sinceSentence(line)).toBe('Since Fri 18:40: 1 task done.');
    expect(line.clauses[0].ids).toEqual(['tasks:this-morning']);
    // Nothing else finished today: no clause, rather than a count with no row to reach.
    expect(compose({ lastLook: at(18, 40) - 24 * 3_600_000, tasks: [doneTask('last-evening', at(22) - 24 * 3_600_000)] })).toBeNull();
  });

  it('keeps the evening before midnight in the working day until 04:00', () => {
    const lastLook = at(18, 40);
    const now = at(2) + 24 * 3_600_000;
    const line = compose({ lastLook, now, tasks: [doneTask('late', at(23))] })!;
    expect(sinceSentence(line)).toBe('Since Sat 18:40: 1 task done.');
  });

  it('triggers at the exact 30-minute away boundary (F12a)', () => {
    const line = compose({
      lastLook: NOW - AWAY_MS,
      lookStart: NOW,
      now: NOW,
      waiting: [item('r1', 'review', NOW - 5 * 60_000)],
    });
    expect(line).not.toBeNull();
    expect(line?.clauses.length).toBeGreaterThan(0);
  });

  it('says one task in the singular', () => {
    expect(sinceSentence(compose({ tasks: [doneTask('t1', at(19))] })!)).toBe('Since 18:40: 1 task done.');
  });
});
