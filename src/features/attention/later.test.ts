import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { Session } from '@/types';
import { canDismiss, changeStamp, DISMISS_STAMP, dismissKeyOf, dismissRequest, isDismissal, isParked, laterReceipt, laterRequest, laterUntil, laterWords, type LaterEntry } from './later';
import type { AttentionItem } from './types';

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const HOUR = 3_600_000;

function item(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: 'tasks:t1:review',
    source: 'tasks',
    sourceId: 't1',
    kind: 'review',
    section: 'decide',
    title: 'Rotate the API keys',
    updatedAt: at(28, 9),
    priority: 'normal',
    freshness: 'live',
    open: { type: 'task', id: 't1' },
    detail: { sessionKey: 'agent:linus:subagent:keys' },
    ...overrides,
  };
}

describe('laterUntil', () => {
  it('In 1 hour is an hour from now', () => {
    expect(laterUntil('hour', at(28, 14, 20))).toBe(at(28, 15, 20));
  });

  it('This evening is 18:00 today, or tomorrow once it is past 17:00', () => {
    expect(laterUntil('evening', at(28, 9))).toBe(at(28, 18));
    expect(laterUntil('evening', at(28, 17))).toBe(at(28, 18));
    expect(laterUntil('evening', at(28, 17, 1))).toBe(at(29, 18));
    expect(laterUntil('evening', at(28, 22))).toBe(at(29, 18));
  });

  it('Tomorrow morning is 09:00 the next day, or this coming 09:00 while the night is still the day before', () => {
    expect(laterUntil('morning', at(28, 14))).toBe(at(29, 9));
    expect(laterUntil('morning', at(28, 23, 50))).toBe(at(29, 9));
    expect(laterUntil('morning', at(29, 1, 30))).toBe(at(29, 9));
  });

  it('When it changes has no time and carries the item stamp', () => {
    expect(laterUntil('change', at(28, 9))).toBeUndefined();
    expect(laterRequest('k', 'change', at(28, 9), 42)).toEqual({ key: 'k', wake: 'change', stamp: 42 });
    expect(laterRequest('k', 'evening', at(28, 9), 42)).toEqual({ key: 'k', wake: 'time', until: at(28, 18) });
  });
});

describe('Dismiss', () => {
  const ask = item({ key: 'asks:agent:linus:main:ask:5', source: 'asks', sourceId: 'agent:linus:main', kind: 'ask' });
  const proposal = item({ key: 'proposals:p1:proposal', source: 'proposals', sourceId: 'p1', kind: 'proposal' });

  it('is for a question, a review and a proposal; approvals have Deny and failures have Mark seen', () => {
    expect((['ask', 'review', 'proposal'] as const).map((kind) => canDismiss({ kind }))).toEqual([true, true, true]);
    expect((['approval', 'task-failed', 'cron-failed', 'session-failed', 'gone-quiet'] as const).map((kind) => canDismiss({ kind })))
      .toEqual([false, false, false, false, false]);
  });

  it('is a change entry nothing wakes: only a new item, a new key, comes up', () => {
    expect(dismissRequest(ask)).toEqual({ key: ask.key, wake: 'change', stamp: DISMISS_STAMP });
    expect(dismissRequest(proposal)).toEqual({ key: proposal.key, wake: 'change', stamp: DISMISS_STAMP });
    const entry: LaterEntry = { ...dismissRequest(ask), parkedAt: at(28, 9) };
    expect(isParked(entry, at(28, 9) + 400 * 24 * HOUR, at(28, 9))).toBe(true);
  });

  it('a review keeps one key, so its dismissal names the task version the card showed', () => {
    const review = item({ detail: { version: 4 } });
    expect(dismissKeyOf(review)).toBe('tasks:t1:review:v4');
    expect(dismissRequest(review)).toEqual({ key: 'tasks:t1:review:v4', wake: 'change', stamp: DISMISS_STAMP });
    expect(dismissKeyOf(item({ detail: { version: 5 } }))).toBe('tasks:t1:review:v5');
  });

  it('ties a review to when it came up, not to the task version, once the server says when', () => {
    const shown = item({ detail: { version: 4, reviewAt: 1_000 } });
    const noted = item({ detail: { version: 5, reviewAt: 1_000 } });
    const nextResult = item({ detail: { version: 6, reviewAt: 2_000 } });
    expect(dismissKeyOf(shown)).toBe('tasks:t1:review:at1000');
    expect(dismissKeyOf(noted)).toBe(dismissKeyOf(shown));
    expect(dismissKeyOf(nextResult)).not.toBe(dismissKeyOf(shown));
  });

  it('reads as dismissed, apart from a Later that waits for a change', () => {
    const dismissed: LaterEntry = { ...dismissRequest(ask), parkedAt: at(28, 9) };
    const parked: LaterEntry = { key: 'k', wake: 'change', stamp: at(28, 9), parkedAt: at(28, 9) };
    expect([isDismissal(dismissed), isDismissal(parked), isDismissal({ wake: 'time', stamp: undefined })]).toEqual([true, false, false]);
    expect(laterWords(dismissed, at(28, 10))).toBe('dismissed');
    expect(laterWords(parked, at(28, 10))).toBe('until it changes');
  });
});

describe('laterWords', () => {
  it('says the time in the day, the weekday on another day, or until it changes', () => {
    expect(laterWords({ wake: 'time', until: at(28, 18) }, at(28, 9))).toBe('until 18:00');
    expect(laterWords({ wake: 'time', until: at(29, 9) }, at(28, 20))).toBe('until Sun 09:00');
    expect(laterWords({ wake: 'change' }, at(28, 9))).toBe('until it changes');
    expect(laterReceipt({ wake: 'time', until: at(28, 18) }, at(28, 9))).toBe('Later until 18:00');
  });
});

describe('isParked', () => {
  const now = at(28, 12);
  it('holds a time entry until its time has come', () => {
    const entry: LaterEntry = { key: 'k', wake: 'time', until: now + HOUR, parkedAt: now - HOUR };
    expect(isParked(entry, 0, now)).toBe(true);
    expect(isParked(entry, 0, now + HOUR)).toBe(false);
  });

  it('holds a change entry until the item shows anything newer than when it was parked', () => {
    const entry: LaterEntry = { key: 'k', wake: 'change', stamp: at(28, 9), parkedAt: now };
    expect(isParked(entry, at(28, 9), now)).toBe(true);
    expect(isParked(entry, at(28, 9) + 1, now)).toBe(false);
    // Without a stamp, when it was parked stands in.
    expect(isParked({ key: 'k', wake: 'change', parkedAt: now }, now - 1, now)).toBe(true);
    expect(isParked({ key: 'k', wake: 'change', parkedAt: now }, now + 1, now)).toBe(false);
  });
});

describe('changeStamp', () => {
  it('is the newest of the item, its thread and its task', () => {
    const sessions = new Map<string, Session>([['agent:linus:subagent:keys', { key: 'agent:linus:subagent:keys', updatedAt: at(28, 10) } as Session]]);
    const tasks = new Map<string, KanbanTask>([['t1', { id: 't1', updatedAt: at(28, 11) } as KanbanTask]]);
    expect(changeStamp(item(), new Map(), new Map())).toBe(at(28, 9));
    expect(changeStamp(item(), sessions, new Map())).toBe(at(28, 10));
    expect(changeStamp(item(), sessions, tasks)).toBe(at(28, 11));
  });
});
