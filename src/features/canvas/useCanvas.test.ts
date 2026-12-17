import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useCanvas } from './useCanvas';

const button = document.createElement('button');
type Props = { room?: string; session?: string; interrupted?: boolean };
const mount = (initialProps: Props) => renderHook(
  ({ room = 'room', session, interrupted = false }: Props) => useCanvas(room, session, true, interrupted),
  { initialProps },
);

it('binds a preview opened before the session was known, then closes when the session changes', () => {
  const { result, rerender } = mount({});
  act(() => result.current.open(button));
  rerender({ session: 'a' });
  expect(result.current.visible).toBe(true);
  rerender({});
  rerender({ session: 'a' });
  expect(result.current.visible).toBe(true);
  rerender({ session: 'b' });
  expect(result.current.visible).toBe(false);
});

it('closes when something needs the screen and stays closed after it', () => {
  const { result, rerender } = mount({ session: 'a' });
  act(() => result.current.open(button));
  rerender({ session: 'a', interrupted: true });
  expect(result.current.visible).toBe(false);
  rerender({ session: 'a' });
  expect(result.current.visible).toBe(false);
});
