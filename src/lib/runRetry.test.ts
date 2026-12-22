import { describe, expect, it } from 'vitest';
import type { GatewayEvent } from '@/types';
import { carriesNoText, latestRetry, readRunRetry, retryWords } from './runRetry';

const NOW = 1_797_959_346_000;
const agent = (stream: string, data: unknown): GatewayEvent => ({ type: 'event', event: 'agent', payload: { sessionKey: 'agent:ben:main', stream, data } });
const chat = (payload: object): GatewayEvent => ({ type: 'event', event: 'chat', payload: { sessionKey: 'agent:ben:main', ...payload } });

describe('readRunRetry', () => {
  it('takes the sentence and time of the agent frame', () => {
    expect(readRunRetry(agent('run_status', {
      phase: 'retrying', message: 'Provider temporarily unavailable. Retrying in 15s (5/8).', retryAt: NOW + 14_277, attempt: 6, maxAttempts: 9, reason: 'server_error',
    }))).toEqual({ message: 'Provider temporarily unavailable. Retrying in 15s (5/8).', retryAt: NOW + 14_277 });
  });

  it('rebuilds the sentence from the numbers of a chat frame', () => {
    const frame = (reason: string, retryAt?: number) => chat({ state: 'status', phase: 'starting_model', retry: { attempt: 6, maxAttempts: 9, reason, retryAt } });
    expect(readRunRetry(frame('server_error', NOW + 14_277), NOW)).toEqual({ message: 'Provider temporarily unavailable. Retrying in 15s (5/8).', retryAt: NOW + 14_277, rebuilt: true });
    expect(readRunRetry(frame('rate_limit', NOW + 3_000), NOW)?.message).toBe('Waiting for rate limit. Retrying in 3s (5/8).');
    expect(readRunRetry(frame('output_limit'), NOW)).toEqual({ message: 'Retrying (5/8).', rebuilt: true });
  });

  it('reads no wait from any other frame', () => {
    for (const frame of [
      agent('run_status', { phase: 'starting_model' }), agent('run_status', { phase: 'retrying', message: ' ' }), agent('run_status', undefined),
      agent('lifecycle', { phase: 'retrying', message: 'x' }), chat({ state: 'status', phase: 'starting_model' }), chat({ state: 'delta', deltaText: '' }),
      { type: 'event', event: 'health', payload: {} } as GatewayEvent,
    ]) expect(readRunRetry(frame)).toBeNull();
  });
});

it('keeps the gateway’s own sentence over one rebuilt for the same wait, whichever came first', () => {
  const own = { message: 'Overloaded. Retrying in 5s.', retryAt: 5 };
  const rebuilt = { message: 'Provider temporarily unavailable. Retrying in 5s (1/8).', retryAt: 5, rebuilt: true as const };
  expect(latestRetry(rebuilt, own)).toBe(own);
  expect(latestRetry(own, rebuilt)).toBe(own);
  expect(latestRetry(own, { ...rebuilt, retryAt: 9 })).toMatchObject({ retryAt: 9 });
  expect(latestRetry(null, rebuilt)).toBe(rebuilt);
});

describe('carriesNoText', () => {
  it('is true only for a text frame with no text', () => {
    expect(carriesNoText(agent('assistant', { text: '', delta: '', replace: true }))).toBe(true);
    expect(carriesNoText(agent('assistant', { delta: '' }))).toBe(true);
    expect(carriesNoText(chat({ state: 'delta', deltaText: '' }))).toBe(true);
    expect(carriesNoText(chat({ state: 'delta', deltaText: '', message: { role: 'assistant', content: [{ type: 'text', text: '' }] } }))).toBe(true);
    for (const frame of [
      agent('assistant', { delta: 'a' }), agent('assistant', { text: 'a', delta: '' }), agent('assistant', {}), agent('tool', { phase: 'start' }),
      chat({ state: 'delta', deltaText: ' ' }), chat({ state: 'delta', deltaText: '', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] } }),
      chat({ state: 'status' }), chat({ state: 'final' }),
    ]) expect(carriesNoText(frame)).toBe(false);
  });
});

describe('retryWords', () => {
  const at = (message: string, left: number, short = false) => retryWords({ message, retryAt: NOW + left }, NOW, short);
  it('counts down inside the gateway’s sentence', () => {
    const provider = 'Provider temporarily unavailable. Retrying in 15s (5/8).';
    expect(at(provider, 14_277)).toBe(provider);
    expect(at(provider, 2_001)).toBe('Provider temporarily unavailable. Retrying in 3s (5/8).');
    expect(at(provider, -5_000)).toBe('Provider temporarily unavailable. Retrying now (5/8).');
    expect(at(provider, 125_000)).toBe('Provider temporarily unavailable. Retrying in 2m 05s (5/8).');
    expect(at('Waiting for rate limit… 12s (attempt 2/9).', 4_000)).toBe('Waiting for rate limit… 4s (attempt 2/9).');
  });
  it('adds the time to a sentence without one, and leaves a wait without a time alone', () => {
    expect(at('Retrying… 2/9', 4_000)).toBe('Retrying… 2/9 4s');
    expect(at('Retrying… 2/9', 0)).toBe('Retrying… 2/9');
    expect(retryWords({ message: 'Retrying in 5s.' }, NOW)).toBe('Retrying in 5s.');
  });
  it('keeps the sentence with the time in a narrow row', () => {
    expect(at('Provider temporarily unavailable. Retrying in 15s (5/8).', 9_000, true)).toBe('Retrying in 9s (5/8).');
    expect(at('Waiting for rate limit… 12s (attempt 2/9).', 9_000, true)).toBe('Waiting for rate limit… 9s (attempt 2/9).');
  });
});
