/** Tests for the one object the turns get, which must stay the same while nothing they show changes. */
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DescribeParty } from './transcript/env';
import type { ChatMsg } from './types';
import { useSteadyEnv } from './useSteadyEnv';

const messages: ChatMsg[] = [{
  role: 'assistant', html: '', rawText: 'Look at this.', timestamp: new Date(0),
  agentMessage: { direction: 'received', sessionKey: 'agent:one:main' },
} as ChatMsg];

const called = (name: string): DescribeParty => () => ({ name, listed: true }) as ReturnType<DescribeParty>;

describe('useSteadyEnv', () => {
  it('stays the same object when only the functions are new', () => {
    const { result, rerender } = renderHook(({ describeParty, onOpenSession }) =>
      useSteadyEnv({ agentName: 'Ada', describeParty, onOpenSession }, messages),
    { initialProps: { describeParty: called('Bo'), onOpenSession: vi.fn() } });
    const before = result.current;
    const latest = vi.fn();
    rerender({ describeParty: called('Bo'), onOpenSession: latest });
    expect(result.current).toBe(before);
    // And calls the function it was given last
    result.current.onOpenSession?.('agent:one:main');
    expect(latest).toHaveBeenCalledWith('agent:one:main');
  });

  it('is a new one when somebody the chat names is called something else', () => {
    const { result, rerender } = renderHook(({ describeParty }) => useSteadyEnv({ agentName: 'Ada', describeParty }, messages),
      { initialProps: { describeParty: called('Bo') } });
    const before = result.current;
    rerender({ describeParty: called('Cy') });
    expect(result.current).not.toBe(before);
    expect(result.current.describeParty?.({ sessionKey: 'agent:one:main' }).name).toBe('Cy');
  });

  it('has no function where none was given', () => {
    const { result } = renderHook(() => useSteadyEnv({ agentName: 'Ada' }, messages));
    expect(result.current.onOpenSession).toBeUndefined();
    expect(result.current.onShowMore).toBeUndefined();
  });
});
