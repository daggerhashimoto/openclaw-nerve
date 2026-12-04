/**
 * The server sender and the worker are built from different tsconfigs, so the
 * contract exists twice. These tests fail if the two drift, and prove a message
 * the server builds is one the worker renders.
 */
import { describe, expect, it } from 'vitest';
import {
  CALL_ACTIONS,
  PUSH_KINDS as SERVER_KINDS,
  PUSH_PAYLOAD_VERSION as SERVER_VERSION,
  buildPushMessage,
} from '../../server/lib/push/payload';
import {
  CALL_ACTION_ANSWER,
  CALL_ACTION_DECLINE,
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

describe('base64url helpers', () => {
  it('round-trips key bytes', () => {
    const bytes = new Uint8Array(65).map((_, index) => (index * 7) % 256);
    expect([...urlBase64ToUint8Array(uint8ArrayToUrlBase64(bytes))]).toEqual([...bytes]);
    expect(uint8ArrayToUrlBase64(bytes)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
