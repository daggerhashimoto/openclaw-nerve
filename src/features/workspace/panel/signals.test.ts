import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { chatsInReview, publishSignals, resetSignals, tasksThatNeedYou, usePanelSignals, type PanelSignals } from './signals';

const task = (id: string, rest: Partial<NonNullable<PanelSignals['tasks']>[number]>) => ({ id, review: false, running: false, sessions: [], ...rest });

describe('panel signals', () => {
  beforeEach(resetSignals);

  it('are unknown until somebody read them', () => {
    const { result } = renderHook(usePanelSignals);
    expect(result.current).toEqual({ approvals: null, tasks: null, failingCrons: null });
    act(() => publishSignals({ failingCrons: 1 }));
    expect(result.current).toEqual({ approvals: null, tasks: null, failingCrons: 1 });
  });

  it('keep their object while nothing changed, so no row renders for nothing', () => {
    const { result } = renderHook(usePanelSignals);
    act(() => publishSignals({ approvals: ['a'], failingCrons: 0 }));
    const before = result.current;
    act(() => publishSignals({ approvals: ['a'], failingCrons: 0 }));
    expect(result.current).toBe(before);
    act(() => publishSignals({ approvals: [] }));
    expect(result.current.approvals).toEqual([]);
  });

  it('count a task once, in Review or held by a question or a command', () => {
    const signals: PanelSignals = {
      approvals: ['deploy'],
      failingCrons: 0,
      tasks: [
        task('done', { review: true, sessions: ['retry'] }),
        task('asks', { running: true, sessions: ['vectors'] }),
        task('waits', { running: true, sessions: ['deploy'] }),
        task('works', { running: true, sessions: ['notes'] }),
        task('rests', { sessions: ['vectors'] }),
      ],
    };
    expect(tasksThatNeedYou(signals, { vectors: true })).toBe(3);
    expect(tasksThatNeedYou({ ...signals, tasks: null }, {})).toBeNull();
  });

  it('name the chat that did the work, or the one that is still in the list', () => {
    const signals: PanelSignals = {
      approvals: null,
      failingCrons: null,
      tasks: [task('1', { review: true, sessions: ['child', 'parent'] }), task('2', { running: true, sessions: ['other'] })],
    };
    expect([...chatsInReview(signals, () => true)]).toEqual(['child']);
    expect([...chatsInReview(signals, (key) => key === 'parent')]).toEqual(['parent']);
    expect([...chatsInReview({ ...signals, tasks: null }, () => true)]).toEqual([]);
  });
});
