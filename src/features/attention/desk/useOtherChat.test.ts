import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import { lastTurns } from './useOtherChat';

const row = (role: 'user' | 'assistant', n: number) => ({ id: `${role}${n}`, role, rawText: `${role} ${n}`, html: '', timestamp: new Date(n * 1000) }) as unknown as ChatMsg;
const talk = (turns: number) => Array.from({ length: turns }, (_, i) => [row('user', i * 2), row('assistant', i * 2 + 1)]).flat();

describe('the last turns of a chat', () => {
  it('are whole: a turn is never cut in the middle', () => {
    const { rows, enough } = lastTurns(talk(5), 2);
    expect(rows.map(({ rawText }) => rawText)).toEqual(['user 6', 'assistant 7', 'user 8', 'assistant 9']);
    expect(enough).toBe(true);
  });

  it('are all there are when there are fewer, and that is said', () => {
    expect(lastTurns(talk(3), 20)).toEqual({ rows: talk(3), enough: false });
    expect(lastTurns([], 20)).toEqual({ rows: [], enough: false });
  });
});
