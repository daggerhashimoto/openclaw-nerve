import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useKept } from './useKept';

it('holds what was known when it began to hold, and lets go again', () => {
  const { result, rerender } = renderHook(({ value, hold }) => useKept(value, hold), { initialProps: { value: 'a', hold: false } });
  rerender({ value: 'b', hold: false });
  expect(result.current).toBe('b');
  rerender({ value: 'b', hold: true });
  rerender({ value: '', hold: true });
  expect(result.current).toBe('b');
  rerender({ value: 'c', hold: false });
  expect(result.current).toBe('c');
  rerender({ value: 'd', hold: true });
  expect(result.current).toBe('d');
});
