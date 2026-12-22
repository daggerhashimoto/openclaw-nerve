import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DISMISSAL_CAP, DISMISSALS_KEY, readDismissals, updateStoredDismissals, withDismissal, withoutDismissal, type Dismissal,
} from './dismissals';

const dismissal: Dismissal = {
  revision: 4, updatedAt: 150, observedThrough: 200, startedAt: 100, idleRevision: 5, plan: [{ text: 'fix', done: true }], cleared: true,
};
const save = (card: string, value = dismissal) => updateStoredDismissals(current => withDismissal(current, card, value));

beforeEach(() => localStorage.clear());
afterEach(() => { vi.restoreAllMocks(); });

describe('saved card dismissals', () => {
  it('returns what was saved and removes only a matching card', () => {
    const other = { revision: 1, observedThrough: 0 };
    save('agent:main:main');
    save('agent:linus:main', other);
    expect(readDismissals()).toEqual({ 'agent:main:main': dismissal, 'agent:linus:main': other });
    updateStoredDismissals(current => withoutDismissal(current, 'agent:main:main', ({ revision }) => revision === 3));
    expect(readDismissals()).toHaveProperty('agent:main:main');
    updateStoredDismissals(current => withoutDismissal(current, 'agent:main:main', ({ revision }) => revision === 4));
    expect(readDismissals()).toEqual({ 'agent:linus:main': other });
  });

  it('writes nothing when there is no dismissal to remove', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    updateStoredDismissals(current => withoutDismissal(current, 'agent:main:main', () => true));
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['{', 'null', '[]', '"text"', '7'])('treats damaged storage as empty: %s', raw => {
    localStorage.setItem(DISMISSALS_KEY, raw);
    expect(readDismissals()).toEqual({});
    save('agent:main:main');
    expect(readDismissals()).toEqual({ 'agent:main:main': dismissal });
  });

  it('drops entries and fields it cannot trust and keeps the rest', () => {
    localStorage.setItem(DISMISSALS_KEY, JSON.stringify({
      good: dismissal, none: null, zero: { ...dismissal, revision: 0 }, text: { ...dismissal, revision: '4' },
      unseen: { revision: 4 },
      extra: { ...dismissal, updatedAt: 'now', startedAt: null, idleRevision: -1, plan: [{ text: 'fix' }], cleared: 'yes', mode: 'open' },
    }));
    expect(readDismissals()).toEqual({ good: dismissal, extra: { revision: 4, observedThrough: 200 } });
  });

  it('keeps the latest dismissals at the cap', () => {
    for (let index = 0; index <= DISMISSAL_CAP; index++) save('card-' + index);
    save('card-1', { ...dismissal, revision: 9 });
    save('card-new');
    const saved = readDismissals();
    expect(Object.keys(saved)).toHaveLength(DISMISSAL_CAP);
    expect(saved).not.toHaveProperty('card-0');
    expect(saved).not.toHaveProperty('card-2');
    expect(saved['card-1'].revision).toBe(9);
  });

  it('never throws when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked'); });
    expect(readDismissals()).toEqual({});
    expect(() => save('agent:main:main')).not.toThrow();
  });
});
