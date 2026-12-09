import { describe, expect, it } from 'vitest';
import type { Session } from '@/types';
import { carryAsks, standingAsks } from './carriedAsks';
import type { ThreadSummary } from './useAttentionSummaries';

const T = new Date(2026, 11, 9, 15, 0).getTime();
const TAYLOR: Session = { key: 'agent:taylor:main', updatedAt: T };
const KIM: Session = { key: 'agent:main:main', updatedAt: T - 5_000 };
const asked = (ask: string, lastAt = T): ThreadSummary => ({ status: 'ready', text: 'x', lastSpeaker: 'agent', lastAt, judged: true, ask });

describe('carried chat questions', () => {
  it('carries a judged question with its chat activity, and nothing that is not one', () => {
    const next = carryAsks(new Map(), {
      'agent:taylor:main': asked('Desk or calls?'),
      'agent:main:main': { status: 'ready', text: 'Done.', lastSpeaker: 'agent', lastAt: T, judged: true },
      'agent:gizmo:main': { status: 'pending', lastSpeaker: 'agent', ask: 'Old?' },
    }, [TAYLOR, KIM]);
    expect([...next.keys()]).toEqual(['agent:taylor:main']);
    expect(next.get('agent:taylor:main')?.activity).toBe(T);
  });

  it('returns the same map when nothing changed', () => {
    const first = carryAsks(new Map(), { 'agent:taylor:main': asked('Desk or calls?') }, [TAYLOR]);
    expect(carryAsks(first, { 'agent:taylor:main': asked('Desk or calls?') }, [{ ...TAYLOR, updatedAt: T + 60_000 }])).toBe(first);
  });

  it('keeps the activity the judgment landed with, so a chat that moved stays dropped', () => {
    const first = carryAsks(new Map(), { 'agent:taylor:main': asked('Desk or calls?') }, [TAYLOR]);
    const moved = [{ ...TAYLOR, updatedAt: T + 60_000 }];
    // The Desk still shows the old question while a new judgment is written.
    const again = carryAsks(first, { 'agent:taylor:main': asked('Desk or calls?') }, moved);
    expect(standingAsks(again, moved)).toEqual({});
    expect(standingAsks(again, [TAYLOR])).toEqual({ 'agent:taylor:main': asked('Desk or calls?') });
  });

  it('takes a new judgment with the activity of its own moment', () => {
    const first = carryAsks(new Map(), { 'agent:taylor:main': asked('Desk or calls?') }, [TAYLOR]);
    const moved = [{ ...TAYLOR, updatedAt: T + 60_000 }];
    const next = carryAsks(first, { 'agent:taylor:main': asked('And the title?', T + 60_000) }, moved);
    expect(standingAsks(next, moved)).toEqual({ 'agent:taylor:main': asked('And the title?', T + 60_000) });
  });

  it('lets go of a question its chat no longer asks', () => {
    const first = carryAsks(new Map(), { 'agent:taylor:main': asked('Desk or calls?') }, [TAYLOR]);
    const next = carryAsks(first, { 'agent:taylor:main': { status: 'ready', text: 'x', lastSpeaker: 'operator', lastAt: T + 1, judged: true } }, [TAYLOR]);
    expect(next.size).toBe(0);
  });
});
