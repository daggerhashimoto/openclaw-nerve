/** Tests for the push payload contract and delivery defaults. */
import { describe, expect, it } from 'vitest';
import {
  CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE,
  CALL_ACTIONS,
  MAX_BODY_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_TITLE_LENGTH,
  PUSH_KINDS,
  PUSH_PAYLOAD_VERSION,
  PushPayloadError,
  buildPushMessage,
  topicFromTag,
} from './payload.js';
import {
  CALL_ACTION_ANSWER as WIRE_CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE as WIRE_CALL_ACTION_DECLINE,
  CALL_ACTIONS as WIRE_CALL_ACTIONS,
  PUSH_KINDS as WIRE_KINDS,
  PUSH_PAYLOAD_VERSION as WIRE_PUSH_PAYLOAD_VERSION,
} from './wire.js';

const NOW = 1_700_000_000_000;

const call = {
  kind: 'call' as const,
  title: 'Linus wants to talk',
  body: 'The build is green; want to review it?',
  tag: 'call:abc123',
  url: '/',
  data: { callId: 'abc123', agentId: 'linus' },
};

describe('kind: call', () => {
  it('rings: urgency high, 45 s TTL, Answer / Decline, topic from the tag', () => {
    const resolved = buildPushMessage(call, {}, NOW);

    expect(resolved.urgency).toBe('high');
    expect(resolved.ttl).toBe(45);
    expect(resolved.topic).toBe(topicFromTag('call:abc123'));
    expect(resolved.message).toEqual({
      v: 1,
      kind: 'call',
      title: 'Linus wants to talk',
      body: 'The build is green; want to review it?',
      tag: 'call:abc123',
      url: '/',
      sentAt: NOW,
      data: { callId: 'abc123', agentId: 'linus', expiresAt: NOW + 45_000 },
      actions: [
        { action: 'answer', title: 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    });
    expect(JSON.parse(resolved.body)).toEqual(resolved.message);
  });

  it('forces the Answer / Decline actions even if the caller passes others', () => {
    const resolved = buildPushMessage({ ...call, actions: [{ action: 'snooze', title: 'Snooze' }] }, {}, NOW);
    expect(resolved.message.actions?.map((a) => a.action)).toEqual(['answer', 'decline']);
  });

  it('requires data.callId', () => {
    expect(() => buildPushMessage({ ...call, data: {} }, {}, NOW)).toThrow(/callId/);
    expect(() => buildPushMessage({ ...call, data: undefined }, {}, NOW)).toThrow(PushPayloadError);
  });

  it('keeps a caller-supplied expiresAt', () => {
    const resolved = buildPushMessage({ ...call, data: { callId: 'x', expiresAt: 42 } }, {}, NOW);
    expect(resolved.message.data?.expiresAt).toBe(42);
  });

  it('derives expiresAt from a custom TTL', () => {
    const resolved = buildPushMessage(call, { ttl: 20 }, NOW);
    expect(resolved.ttl).toBe(20);
    expect(resolved.message.data?.expiresAt).toBe(NOW + 20_000);
  });
});

describe('kind: call-cancel', () => {
  const cancel = { kind: 'call-cancel' as const, title: 'Call ended', body: '', tag: 'call:abc123' };

  it('shares the call topic so a cancel replaces a still-queued ring', () => {
    const ring = buildPushMessage(call, {}, NOW);
    const stop = buildPushMessage(cancel, {}, NOW);

    expect(stop.topic).toBe(ring.topic);
    expect(stop.urgency).toBe('high');
    expect(stop.ttl).toBe(60);
    expect(stop.message.actions).toBeUndefined();
    expect(stop.message.tag).toBe(ring.message.tag);
  });
});

describe('kind: notice', () => {
  it('is normal urgency, 1 h TTL, no implicit topic, custom actions allowed', () => {
    const resolved = buildPushMessage(
      {
        kind: 'notice',
        title: 'Deploy finished',
        body: 'nerve-redesign is live',
        tag: 'deploy',
        url: '/?view=kanban',
        actions: [{ action: 'open-board', title: 'Open board' }],
      },
      {},
      NOW,
    );

    expect(resolved.urgency).toBe('normal');
    expect(resolved.ttl).toBe(3600);
    expect(resolved.topic).toBeUndefined();
    expect(resolved.message.actions).toEqual([{ action: 'open-board', title: 'Open board' }]);
    expect(resolved.message.url).toBe('/?view=kanban');
  });

  it('lets options override ttl, urgency and topic', () => {
    const resolved = buildPushMessage(
      { kind: 'notice', title: 't', body: '', tag: 'x' },
      { ttl: 0, urgency: 'low', topic: 'my-topic' },
      NOW,
    );
    expect(resolved).toMatchObject({ ttl: 0, urgency: 'low', topic: 'my-topic' });
  });
});

describe('validation', () => {
  const base = { kind: 'notice' as const, title: 'T', body: 'B', tag: 'tag' };

  it('rejects unknown kinds, empty title or tag, and a non-string title', () => {
    expect(() => buildPushMessage({ ...base, kind: 'ring' as never }, {}, NOW)).toThrow(/kind/);
    expect(() => buildPushMessage({ ...base, title: '  ' }, {}, NOW)).toThrow(/title/);
    expect(() => buildPushMessage({ ...base, tag: '' }, {}, NOW)).toThrow(/tag/);
    expect(() => buildPushMessage({ ...base, title: 5 as never }, {}, NOW)).toThrow(/title/);
  });

  it('truncates a long title and body instead of failing an agent-written message', () => {
    const resolved = buildPushMessage(
      { ...base, title: 'x'.repeat(500), body: 'y'.repeat(2000) },
      {},
      NOW,
    );
    expect(resolved.message.title).toHaveLength(MAX_TITLE_LENGTH);
    expect(resolved.message.title.endsWith('…')).toBe(true);
    expect(resolved.message.body).toHaveLength(MAX_BODY_LENGTH);
  });

  it.each(['https://evil.example/', '//evil.example/', 'relative/path', '/a\\b', '/a\nb'])(
    'rejects a url that is not a same-origin path: %j',
    (url) => {
      expect(() => buildPushMessage({ ...base, url }, {}, NOW)).toThrow(/url/);
    },
  );

  it('rejects out-of-range ttl and unknown urgency', () => {
    expect(() => buildPushMessage(base, { ttl: -1 }, NOW)).toThrow(/ttl/);
    expect(() => buildPushMessage(base, { ttl: 1.5 }, NOW)).toThrow(/ttl/);
    expect(() => buildPushMessage(base, { ttl: 99_999_999 }, NOW)).toThrow(/ttl/);
    expect(() => buildPushMessage(base, { urgency: 'urgent' as never }, NOW)).toThrow(/urgency/);
  });

  it('rejects an invalid topic and too many or malformed actions', () => {
    expect(() => buildPushMessage(base, { topic: 'has space' }, NOW)).toThrow(/topic/);
    expect(() => buildPushMessage(base, { topic: 'x'.repeat(33) }, NOW)).toThrow(/topic/);
    expect(() =>
      buildPushMessage(
        { ...base, actions: [1, 2, 3].map((n) => ({ action: `a${n}`, title: 'A' })) },
        {},
        NOW,
      ),
    ).toThrow(/at most 2/);
    expect(() =>
      buildPushMessage({ ...base, actions: [{ action: 'Bad Id', title: 'A' }] }, {}, NOW),
    ).toThrow(/action/);
  });

  it('rejects a payload that would exceed the push size limit', () => {
    expect(() =>
      buildPushMessage({ ...base, data: { blob: 'z'.repeat(MAX_PAYLOAD_BYTES) } }, {}, NOW),
    ).toThrow(/exceeds/);
  });

  it('rejects data that is not an object', () => {
    expect(() => buildPushMessage({ ...base, data: [] as never }, {}, NOW)).toThrow(/data/);
  });
});

describe('topicFromTag', () => {
  it('keeps a short URL-safe tag and hashes anything else to a valid topic', () => {
    expect(topicFromTag('call-abc123')).toBe('call-abc123');
    const hashed = topicFromTag('call:abc123');
    expect(hashed).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(topicFromTag('call:abc123')).toBe(hashed);
    expect(topicFromTag('call:abc124')).not.toBe(hashed);
    expect(topicFromTag('x'.repeat(80))).toHaveLength(32);
  });
});

describe('shared wire contract', () => {
  it('re-exports the exact wire constants from wire.ts', () => {
    expect(PUSH_PAYLOAD_VERSION).toBe(WIRE_PUSH_PAYLOAD_VERSION);
    expect(PUSH_KINDS).toBe(WIRE_KINDS);
    expect(CALL_ACTIONS).toBe(WIRE_CALL_ACTIONS);
    expect(CALL_ACTION_ANSWER).toBe(WIRE_CALL_ACTION_ANSWER);
    expect(CALL_ACTION_DECLINE).toBe(WIRE_CALL_ACTION_DECLINE);
  });

  it('emits the wire version and a numeric sentAt matching now', () => {
    const resolved = buildPushMessage(call, {}, NOW);

    expect(resolved.message.v).toBe(PUSH_PAYLOAD_VERSION);
    expect(typeof resolved.message.sentAt).toBe('number');
    expect(resolved.message.sentAt).toBe(NOW);

    const parsed = JSON.parse(resolved.body) as { v: number; sentAt: number };
    expect(parsed.v).toBe(PUSH_PAYLOAD_VERSION);
    expect(parsed.sentAt).toBe(NOW);
  });

  it('defaults sentAt to a numeric timestamp when now is omitted', () => {
    const resolved = buildPushMessage({ kind: 'notice', title: 'T', body: 'B', tag: 'tag' });

    expect(resolved.message.v).toBe(PUSH_PAYLOAD_VERSION);
    expect(typeof resolved.message.sentAt).toBe('number');
  });
});
