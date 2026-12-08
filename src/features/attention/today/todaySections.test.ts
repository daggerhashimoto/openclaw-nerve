import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { readSections, TODAY_SECTIONS_KEY, useTodaySections } from './todaySections';

describe('useTodaySections', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('opens a collapsed section when toggle runs while a jump set(section, true) is queued before render', () => {
    const { result } = renderHook(() => useTodaySections(false));
    // 'earlier' starts collapsed by default.
    expect(result.current.open.earlier).toBe(false);

    // Simulate a navigation jump queuing set('earlier', true) and the user clicking
    // the still-collapsed heading before React commits the queued open.
    act(() => {
      result.current.set('earlier', true);
      result.current.toggle('earlier');
    });

    expect(result.current.open.earlier).toBe(true);
    expect(readSections(false).earlier).toBe(true);
    expect(JSON.parse(localStorage.getItem(TODAY_SECTIONS_KEY) ?? '{}').desk?.earlier).toBe(true);

    // Once rendered open, clicking the open heading closes it and persists false.
    act(() => {
      result.current.toggle('earlier');
    });

    expect(result.current.open.earlier).toBe(false);
    expect(readSections(false).earlier).toBe(false);
  });
});
