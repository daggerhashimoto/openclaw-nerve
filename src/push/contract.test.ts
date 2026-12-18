/**
 * The server sender and the worker are built from different tsconfigs, so the
 * shared constants live in `server/lib/push/wire.ts`. These tests fail if the
 * two sides drift, and prove a message the server builds is one the worker
 * renders.
 */
import { describe, expect, it } from 'vitest';
import {
  CALL_ACTION_ANSWER as WIRE_CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE as WIRE_CALL_ACTION_DECLINE,
  CALL_ACTIONS as WIRE_CALL_ACTIONS,
  PUSH_KINDS as WIRE_KINDS,
  PUSH_PAYLOAD_VERSION as WIRE_VERSION,
} from '../../server/lib/push/wire';
import {
  CALL_ACTION_ANSWER as SERVER_CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE as SERVER_CALL_ACTION_DECLINE,
  CALL_ACTIONS as SERVER_CALL_ACTIONS,
  PUSH_KINDS as SERVER_KINDS,
  PUSH_PAYLOAD_VERSION as SERVER_VERSION,
  buildPushMessage,
} from '../../server/lib/push/payload';
import {
  CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE,
  CALL_ACTIONS,
  PUSH_KINDS,
  PUSH_PAYLOAD_VERSION,
} from './contract';
import { parseCallDeepLink } from '../features/calls/deepLink';
import { buildNotification, parsePushMessage, resolveClickUrl } from '../sw/push';
import { uint8ArrayToUrlBase64, urlBase64ToUint8Array } from './encoding';

describe('server / worker contract', () => {
  it('agrees on kinds, version and call actions', () => {
    expect([...PUSH_KINDS]).toEqual([...SERVER_KINDS]);
    expect(PUSH_PAYLOAD_VERSION).toBe(SERVER_VERSION);
    expect([...CALL_ACTIONS]).toEqual([CALL_ACTION_ANSWER, CALL_ACTION_DECLINE]);
  });

  it('shares the exact wire constants from wire.ts on both sides', () => {
    expect(PUSH_KINDS).toBe(WIRE_KINDS);
    expect(CALL_ACTIONS).toBe(WIRE_CALL_ACTIONS);
    expect(PUSH_PAYLOAD_VERSION).toBe(WIRE_VERSION);
    expect(CALL_ACTION_ANSWER).toBe(WIRE_CALL_ACTION_ANSWER);
    expect(CALL_ACTION_DECLINE).toBe(WIRE_CALL_ACTION_DECLINE);

    expect(SERVER_KINDS).toBe(WIRE_KINDS);
    expect(SERVER_CALL_ACTIONS).toBe(WIRE_CALL_ACTIONS);
    expect(SERVER_VERSION).toBe(WIRE_VERSION);
    expect(SERVER_CALL_ACTION_ANSWER).toBe(WIRE_CALL_ACTION_ANSWER);
    expect(SERVER_CALL_ACTION_DECLINE).toBe(WIRE_CALL_ACTION_DECLINE);
  });

  it('renders what the server builds: a call round-trips into a ringing notification and a click URL', () => {
    const { body, message } = buildPushMessage({
      kind: 'call',
      title: 'Linus wants to talk',
      body: 'Review the build',
      tag: 'call:call_c42abcdef',
      url: '/',
      data: { callId: 'call_c42abcdef', agentId: 'linus' },
    });

    const received = parsePushMessage({ json: () => JSON.parse(body), text: () => body });
    expect(received).toEqual(message);

    const { title, options } = buildNotification(received);
    expect(title).toBe('Linus wants to talk');
    expect(options).toMatchObject({ tag: 'call:call_c42abcdef', requireInteraction: true });
    expect(options.actions?.map((action) => action.action)).toEqual(['answer', 'decline']);

    const stored = options.data as Parameters<typeof resolveClickUrl>[0];
    const url = resolveClickUrl(stored, 'answer', 'https://nerve.test');
    // The click URL is one the app's own deep-link reader takes as an Answer
    expect(parseCallDeepLink(new URL(url).search)).toEqual({ callId: 'call_c42abcdef', action: 'answer' });
  });

  it('renders what the server builds: a cancel keeps the tag the worker closes by', () => {
    const ring = buildPushMessage({
      kind: 'call',
      title: 't',
      body: '',
      tag: 'call:c-42',
      data: { callId: 'c-42' },
    });
    const cancel = buildPushMessage({ kind: 'call-cancel', title: 'Call ended', body: '', tag: 'call:c-42' });

    expect(parsePushMessage({ json: () => JSON.parse(cancel.body), text: () => '' })).toMatchObject({
      kind: 'call-cancel',
      tag: ring.message.tag,
    });
  });
});

describe('sender / receiver validation', () => {
  const NOW = 1_700_000_000_000;

  it('sender always emits the wire version and a numeric sentAt matching now', () => {
    const { body, message } = buildPushMessage(
      {
        kind: 'notice',
        title: 'Deploy finished',
        body: 'live',
        tag: 'deploy',
        url: '/',
      },
      {},
      NOW,
    );

    expect(message.v).toBe(PUSH_PAYLOAD_VERSION);
    expect(typeof message.sentAt).toBe('number');
    expect(message.sentAt).toBe(NOW);

    const parsed = JSON.parse(body) as { v: number; sentAt: number };
    expect(parsed.v).toBe(PUSH_PAYLOAD_VERSION);
    expect(parsed.sentAt).toBe(NOW);
  });

  it('receiver accepts a wire payload without sentAt and leaves it undefined', () => {
    const withoutSentAt = {
      v: PUSH_PAYLOAD_VERSION,
      kind: 'notice' as const,
      title: 'Deploy finished',
      body: 'live',
      tag: 'deploy',
      url: '/?view=kanban',
      data: { deploy: 'nerve' },
      actions: [{ action: 'open-board', title: 'Open board' }],
    };
    const json = JSON.stringify(withoutSentAt);
    const received = parsePushMessage({ json: () => JSON.parse(json), text: () => json });

    expect(received).toEqual(withoutSentAt);
    expect(received.sentAt).toBeUndefined();
  });

  it('receiver accepts a wire payload with sentAt', () => {
    const withSentAt = {
      v: PUSH_PAYLOAD_VERSION,
      kind: 'notice' as const,
      title: 'Deploy finished',
      body: 'live',
      tag: 'deploy',
      url: '/',
      sentAt: NOW,
    };
    const json = JSON.stringify(withSentAt);
    const received = parsePushMessage({ json: () => JSON.parse(json), text: () => json });

    expect(received).toEqual(withSentAt);
    expect(received.sentAt).toBe(NOW);
  });
});

describe('base64url helpers', () => {
  it('round-trips key bytes', () => {
    const bytes = new Uint8Array(65).map((_, index) => (index * 7) % 256);
    expect([...urlBase64ToUint8Array(uint8ArrayToUrlBase64(bytes))]).toEqual([...bytes]);
    expect(uint8ArrayToUrlBase64(bytes)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
