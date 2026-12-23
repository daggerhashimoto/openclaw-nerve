import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { asideOf, chatsInReview, needsOnBoard, needsYou, publishSignals, resetSignals, usePanelSignals, type PanelSignals } from './signals';

const task = (id: string, rest: Partial<NonNullable<PanelSignals['tasks']>[number]>) => ({ id, review: false, running: false, sessions: [], ...rest });

describe('panel signals', () => {
  beforeEach(resetSignals);

  it('are unknown until somebody read them', () => {
    const { result } = renderHook(usePanelSignals);
    expect(result.current).toEqual({ approvals: null, tasks: null, proposals: null, failingCrons: null, aside: null });
    act(() => publishSignals({ failingCrons: 1 }));
    expect(result.current).toEqual({ approvals: null, tasks: null, proposals: null, failingCrons: 1, aside: null });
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
      aside: null,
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

  it('leave out what was set aside on the Desk, by what the task needs', () => {
    const signals: Omit<PanelSignals, 'failingCrons'> = {
      approvals: ['deploy'],
      proposals: 2,
      tasks: [
        task('later', { review: true, sessions: ['retry'] }),
        task('done', { review: true, sessions: ['notes'] }),
        task('asks', { running: true, sessions: ['vectors'] }),
        task('waits', { running: true, sessions: ['deploy'] }),
      ],
      aside: asideOf([
        { source: 'tasks', sourceId: 'later', detail: {} },
        { source: 'proposals', sourceId: 'p1', detail: {} },
        { source: 'asks', sourceId: 'q1', detail: { sessionKey: 'vectors' } },
        { source: 'approvals', sourceId: 'a1', detail: { sessionKey: 'deploy' } },
        // A failed cron that was set aside has no place on the board
        { source: 'crons', sourceId: 'c1', detail: {} },
      ]),
    };
    expect(needsOnBoard(signals, { vectors: true })).toEqual({ review: 1, answer: 0, approve: 0, proposals: 1 });
    expect(needsOnBoard({ ...signals, aside: null }, { vectors: true })).toEqual({ review: 2, answer: 1, approve: 1, proposals: 2 });
    // More was set aside than is known to wait: never less than nothing
    expect(needsOnBoard({ ...signals, proposals: 0 }, {})?.proposals).toBe(0);
  });

  it('name the chat that did the work, or the one that is still in the list', () => {
    const signals: PanelSignals = {
      aside: null,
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
