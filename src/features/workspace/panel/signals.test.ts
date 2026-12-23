import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { chatsInReview, needsOnBoard, needsYou, publishSignals, resetSignals, usePanelSignals, type PanelSignals } from './signals';

const task = (id: string, rest: Partial<NonNullable<PanelSignals['tasks']>[number]>) => ({ id, review: false, running: false, sessions: [], ...rest });

describe('panel signals', () => {
  beforeEach(resetSignals);

  it('are unknown until somebody read them', () => {
    const { result } = renderHook(usePanelSignals);
    expect(result.current).toEqual({ approvals: null, tasks: null, proposals: null, failingCrons: null });
    act(() => publishSignals({ failingCrons: 1 }));
    expect(result.current).toEqual({ approvals: null, tasks: null, proposals: null, failingCrons: 1 });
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

  it('count a task once, in Review or held by a question or a command, and what agents propose', () => {
    const signals: PanelSignals = {
      approvals: ['deploy', 'vectors'],
      failingCrons: 0,
      proposals: 2,
      tasks: [
        task('done', { review: true, sessions: ['retry'] }),
        task('asks', { running: true, sessions: ['vectors'] }),
        task('waits', { running: true, sessions: ['deploy'] }),
        task('works', { running: true, sessions: ['notes'] }),
        task('rests', { sessions: ['vectors'] }),
      ],
    };
    expect(needsOnBoard(signals, { vectors: true })).toEqual({ review: 1, answer: 1, approve: 1, proposals: 2 });
    expect(needsOnBoard({ ...signals, tasks: null }, {})).toBeNull();
    const quiet = { ...signals, tasks: [task('works', { running: true, sessions: ['notes'] })] };
    expect(needsYou(needsOnBoard(quiet, {}))).toBe(true);
    expect(needsYou(needsOnBoard({ ...quiet, proposals: null }, {}))).toBe(false);
    expect(needsYou(null)).toBe(false);
  });

  it('name the chat that did the work, or the one that is still in the list', () => {
    const signals: PanelSignals = {
      approvals: null,
      failingCrons: null,
      proposals: null,
      tasks: [task('1', { review: true, sessions: ['child', 'parent'] }), task('2', { running: true, sessions: ['other'] })],
    };
    expect([...chatsInReview(signals, () => true)]).toEqual(['child']);
    expect([...chatsInReview(signals, (key) => key === 'parent')]).toEqual(['parent']);
    expect([...chatsInReview({ ...signals, tasks: null }, () => true)]).toEqual([]);
  });
});
