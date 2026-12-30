import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import { isNewestOutcome, nextWord, outcomeOfFinal, type LastWord, type RunOutcome } from './runOutcome';

const MINUTE = 60_000;
const row = (role: ChatMsg['role'], more: Partial<ChatMsg> = {}): ChatMsg => ({ role, html: 'x', rawText: 'x', timestamp: new Date(0), ...more });
const failedTurn = (key: string, at = 0): ChatMsg[] => [
  row('user', { idempotencyKey: `${key}:user`, timestamp: new Date(at) }),
  row('assistant', { terminalRunId: key, terminalError: true, timestamp: new Date(at) }),
];
/** What a tab has heard, one word after the other, a second apart. */
const heard = (...words: [key: string | null, outcome: RunOutcome, sessionId?: string][]) => words
  .reduce<LastWord | undefined>((last, [key, outcome, sessionId], i) => nextWord(last, { key, outcome, at: i * 1_000, sessionId }), undefined);

describe('isNewestOutcome', () => {
  it('takes the transcript at its word while nothing else was heard', () => {
    expect(isNewestOutcome(failedTurn('a'), 'a', undefined)).toBe(true);
    expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'failed']))).toBe(true);
    // Its end was missed: the transcript is how this tab learns of it.
    expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'sent']))).toBe(true);
  });

  it.each<[string | null, RunOutcome]>([['b', 'failed'], ['b', 'well'], ['b', 'stopped'], ['b', 'sent'], [null, 'failed']])(
    'is over once %s was heard to be %s and the transcript is behind', (key, outcome) => {
      expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'failed'], [key, outcome]))).toBe(false);
      // Also for a chat this tab knew nothing of before.
      expect(isNewestOutcome(failedTurn('a'), 'a', heard([key, outcome]))).toBe(false);
    },
  );

  it('goes by the transcript when that names the run heard of before the failure', () => {
    const messages = [...failedTurn('a'), ...failedTurn('b')];
    expect(isNewestOutcome(messages, 'b', heard(['a', 'failed']))).toBe(true);
    expect(isNewestOutcome(messages, 'b', heard(['a', 'well']))).toBe(true);
  });

  it('goes by time when the transcript has no trace of the run, and stays out of it when that is close', () => {
    expect(isNewestOutcome(failedTurn('b', 5 * MINUTE), 'b', heard(['cron', 'failed']))).toBe(true);
    expect(isNewestOutcome(failedTurn('b', 5 * MINUTE), 'b', heard([null, 'failed']))).toBe(true);
    expect(isNewestOutcome(failedTurn('b', MINUTE / 2), 'b', heard(['cron', 'failed']))).toBe(false);
  });

  it('never brings back a prompt something else came after, however the clocks differ', () => {
    expect(isNewestOutcome(failedTurn('a', 60 * MINUTE), 'a', heard(['a', 'failed'], ['cron', 'failed']))).toBe(false);
    expect(isNewestOutcome(failedTurn('a', 60 * MINUTE), 'a', heard(['a', 'failed'], ['b', 'failed'], ['c', 'well']))).toBe(false);
  });

  it('is over when the same run ended well after its failure, or was stopped', () => {
    expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'failed'], ['a', 'well']))).toBe(false);
    expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'stopped'], ['a', 'failed']))).toBe(false);
    expect(isNewestOutcome(failedTurn('a'), 'a', heard(['a', 'well'], ['a', 'failed']))).toBe(true);
  });

  it('keeps the conversation before a reset apart from the one after it', () => {
    const before = heard(['a', 'failed', 'one'], ['cron', 'failed', 'one']);
    expect(isNewestOutcome(failedTurn('b'), 'b', before, 'two')).toBe(true);
    // Rows still shown from the old conversation.
    expect(isNewestOutcome(failedTurn('a'), 'a', before, 'two')).toBe(false);
    expect(nextWord(before, { key: 'b', outcome: 'failed', at: 9, sessionId: 'two' }).past).toEqual([]);
  });
});

describe('outcomeOfFinal', () => {
  const message = (stopReason?: string) => ({ role: 'assistant' as const, content: 'x', ...(stopReason ? { stopReason } : {}) });

  it('knows an error the gateway delivers as the last reply', () => {
    expect(outcomeOfFinal({ message: message() })).toBe('well');
    expect(outcomeOfFinal({ message: 'Done' })).toBe('well');
    expect(outcomeOfFinal({})).toBe('well');
    expect(outcomeOfFinal({ message: message('error') })).toBe('failed');
    expect(outcomeOfFinal({ messages: [message('error'), message('stop')] })).toBe('well');
    expect(outcomeOfFinal({ stopReason: 'error' })).toBe('failed');
  });
});
