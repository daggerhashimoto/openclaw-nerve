import { describe, expect, it } from 'vitest';
import { dayKey } from './utils';

describe('dayKey', () => {
  it('keys days by the local calendar date', () => {
    expect(dayKey(new Date(2026, 0, 5, 0, 1))).toBe('2026-01-05');
    expect(dayKey(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
