/** Tests for native push message builders. */
import { describe, expect, it } from 'vitest';
import {
  agentDisplayName,
  buildIncomingCallMessage,
  buildTestCallMessage,
  deliveryFor,
  MAX_PUSH_REASON_CHARS,
  TEST_RING_MS,
} from './payload.js';

const NOW = 1_795_900_000_000;

describe('native push payload', () => {
  it('names agents for the ringing screen', () => {
    expect(agentDisplayName('linus')).toBe('Linus');
    expect(agentDisplayName('ops-bot')).toBe('Ops bot');
    expect(agentDisplayName('')).toBe('Agent');
  });

  it('truncates long reasons by character, not byte', () => {
    const message = buildIncomingCallMessage({
      id: 'call_abcdefgh1234',
      agentId: 'linus',
      reason: '☎'.repeat(MAX_PUSH_REASON_CHARS + 50),
      urgency: 'critical',
      createdAt: NOW,
      ringUntil: NOW + 45_000,
      state: 'ringing',
    }, NOW);
    expect(Array.from(message.reason)).toHaveLength(MAX_PUSH_REASON_CHARS);
    expect(message.reason.endsWith('…')).toBe(true);
    expect(message.urgency).toBe('critical');
  });

  it('builds a short test ring without call actions', () => {
    const message = buildTestCallMessage(NOW);
    expect(message).toMatchObject({ type: 'test', agentName: 'Nerve', ringUntil: NOW + TEST_RING_MS });
    expect(message.id).toMatch(/^test_/);
    expect(message.answerPath).toBeUndefined();
    expect(message.declinePath).toBeUndefined();
    expect(deliveryFor(message, NOW)).toEqual({ ttlSeconds: 20, collapseKey: message.id });
  });

  it('never gives a late call a zero or negative TTL', () => {
    const message = buildTestCallMessage(NOW);
    expect(deliveryFor(message, NOW + 60_000).ttlSeconds).toBe(1);
  });
});
