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
  isPushActionMessage,
  parseCallIntent,
} from './contract';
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
      tag: 'call:c-42',
      url: '/',
      data: { callId: 'c-42', agentId: 'linus' },
    });

    const received = parsePushMessage({ json: () => JSON.parse(body), text: () => body });
    expect(received).toEqual(message);

    const { title, options } = buildNotification(received);
    expect(title).toBe('Linus wants to talk');
    expect(options).toMatchObject({ tag: 'call:c-42', requireInteraction: true });
    expect(options.actions?.map((action) => action.action)).toEqual(['answer', 'decline']);

    const stored = options.data as Parameters<typeof resolveClickUrl>[0];
    const url = resolveClickUrl(stored, 'answer', 'https://nerve.test');
    expect(parseCallIntent(new URL(url).search)).toEqual({ callId: 'c-42', action: 'answer' });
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

describe('parseCallIntent', () => {
  it('reads call and action', () => {
    expect(parseCallIntent('?call=abc&action=answer')).toEqual({ callId: 'abc', action: 'answer' });
    expect(parseCallIntent('?call=abc&action=decline')).toEqual({ callId: 'abc', action: 'decline' });
  });

  it('treats a missing or unknown action as a plain open, never an Answer', () => {
    expect(parseCallIntent('?call=abc')).toEqual({ callId: 'abc', action: null });
    expect(parseCallIntent('?call=abc&action=rm-rf')).toEqual({ callId: 'abc', action: null });
  });

  it('returns null without a call id', () => {
    expect(parseCallIntent('')).toBeNull();
    expect(parseCallIntent('?action=answer')).toBeNull();
    expect(parseCallIntent('?call=')).toBeNull();
  });
});

describe('isPushActionMessage', () => {
  it('accepts a worker message and rejects everything else', () => {
    expect(
      isPushActionMessage({ type: 'nerve:push-action', action: 'answer', kind: 'call', tag: 't', url: '/' }),
    ).toBe(true);
    expect(isPushActionMessage({ type: 'SKIP_WAITING' })).toBe(false);
    expect(isPushActionMessage(null)).toBe(false);
    expect(isPushActionMessage('nerve:push-action')).toBe(false);
  });
});

describe('base64url helpers', () => {
  it('round-trips key bytes', () => {
    const bytes = new Uint8Array(65).map((_, index) => (index * 7) % 256);
    expect([...urlBase64ToUint8Array(uint8ArrayToUrlBase64(bytes))]).toEqual([...bytes]);
    expect(uint8ArrayToUrlBase64(bytes)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
