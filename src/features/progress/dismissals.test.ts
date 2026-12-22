import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISMISSAL_CAP, readDismissals, saveDismissal, withDismissal } from './dismissals';

const KEY = 'nerve:progress:dismissed';
const dismissal = { revision: 4, updatedAt: 150, observedThrough: 200, idleRevision: 5 };

beforeEach(() => localStorage.clear());
afterEach(() => { vi.restoreAllMocks(); });

describe('saved card dismissals', () => {
  it('returns what was saved and removes only the named card', () => {
    saveDismissal('agent:main:main', dismissal);
    saveDismissal('agent:linus:main', { revision: 1, observedThrough: 0 });
    expect(readDismissals()).toEqual({ 'agent:main:main': dismissal, 'agent:linus:main': { revision: 1, observedThrough: 0 } });
    saveDismissal('agent:main:main');
    expect(readDismissals()).toEqual({ 'agent:linus:main': { revision: 1, observedThrough: 0 } });
  });

  it('writes nothing when there is no dismissal to remove', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    saveDismissal('agent:main:main');
    expect(write).not.toHaveBeenCalled();
    const current = { 'agent:linus:main': dismissal };
    expect(withDismissal(current, 'agent:main:main')).toBe(current);
  });

  it.each(['{', 'null', '[]', '"text"', '7'])('treats damaged storage as empty: %s', raw => {
    localStorage.setItem(KEY, raw);
    expect(readDismissals()).toEqual({});
    saveDismissal('agent:main:main', dismissal);
    expect(readDismissals()).toEqual({ 'agent:main:main': dismissal });
  });

  it('drops entries it cannot trust and keeps the rest', () => {
    localStorage.setItem(KEY, JSON.stringify({
      good: dismissal, none: null, zero: { ...dismissal, revision: 0 }, text: { ...dismissal, revision: '4' },
      unseen: { revision: 4 }, extra: { ...dismissal, updatedAt: 'now', idleRevision: -1, mode: 'open' },
    }));
    expect(readDismissals()).toEqual({ good: dismissal, extra: { revision: 4, observedThrough: 200 } });
  });

  it('keeps the latest dismissals at the cap', () => {
    for (let index = 0; index <= DISMISSAL_CAP; index++) saveDismissal('card-' + index, dismissal);
    saveDismissal('card-1', { ...dismissal, revision: 9 });
    saveDismissal('card-new', dismissal);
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
    expect(() => saveDismissal('agent:main:main', dismissal)).not.toThrow();
  });
});
