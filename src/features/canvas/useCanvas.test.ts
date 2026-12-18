import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useCanvas } from './useCanvas';

const button = document.createElement('button');
type Props = { room?: string; session?: string; interrupted?: boolean; agent?: string };
const mount = (initialProps: Props) => renderHook(
  ({ room = 'room', session, interrupted = false, agent = 'main' }: Props) => useCanvas(room, session, true, interrupted, agent),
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

it('keeps the agent a workspace preview was opened for, and adopts the first one named after it', () => {
  const { result, rerender } = mount({ session: 'a', agent: 'research' });
  act(() => result.current.open(button, 'reports/r.html'));
  rerender({ session: 'a', agent: '' });
  expect(result.current).toMatchObject({ visible: true, path: 'reports/r.html', agentId: 'research' });
  rerender({ session: 'a', agent: 'main' });
  expect(result.current.agentId).toBe('research');

  const late = mount({ session: 'a', agent: '' });
  act(() => late.result.current.open(button, 'reports/r.html'));
  expect(late.result.current.agentId).toBe('');
  late.rerender({ session: 'a', agent: 'research' });
  expect(late.result.current.agentId).toBe('research');
});
