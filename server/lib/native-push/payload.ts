/**
 * Messages Nerve sends to the native app, before sealing.
 *
 * The shapes mirror `CallMessage.kt` in the Android app; change both together.
 * Only the call-request fields the app needs are read, so the builders accept
 * any object with those fields (the incoming-calls `CallRequest` qualifies).
 * @module
 */

import { randomBytes } from 'node:crypto';

export const NATIVE_MESSAGE_VERSION = 1;

/** Max reason length in a push. FCM data payloads are capped at 4 KB. */
export const MAX_PUSH_REASON_CHARS = 400;

/** How long a `call-ended` message may wait in FCM for an offline phone. */
export const CALL_ENDED_TTL_SECONDS = 10 * 60;

/** How long a test call rings. */
export const TEST_RING_MS = 20_000;

/** The call-request fields the native channel reads. */
export interface NativeCallRequest {
  id: string;
  agentId: string;
  reason: string;
  urgency: 'normal' | 'critical' | string;
  createdAt: number;
  ringUntil: number;
  state: string;
  endedAt?: number;
}

interface BaseMessage {
  v: typeof NATIVE_MESSAGE_VERSION;
  id: string;
  agentId: string;
  agentName: string;
  sentAt: number;
}

export interface IncomingCallMessage extends BaseMessage {
  type: 'call' | 'test';
  reason: string;
  urgency: 'normal' | 'critical';
  createdAt: number;
  ringUntil: number;
  /** Relative deep link that answers the call in the web app. Absent for tests. */
  answerPath?: string;
  /** API path the app posts to decline. Absent for tests. */
  declinePath?: string;
}

export interface CallEndedMessage extends BaseMessage {
  type: 'call-ended';
  state: string;
  endedAt: number;
}

export type NativeMessage = IncomingCallMessage | CallEndedMessage;

/** A name made from the id when the Gateway gives none: `linus` → `Linus`, `ops-bot` → `Ops bot`. */
export function agentDisplayName(agentId: string): string {
  const words = agentId.replace(/[-_]+/g, ' ').trim();
  if (!words) return 'Agent';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** Same as `buildCallDeepLink(id, 'answer')` in the call-request store. */
export function answerPathFor(id: string): string {
  return `/?call=${encodeURIComponent(id)}&action=answer`;
}

export function buildIncomingCallMessage(
  request: NativeCallRequest,
  now = Date.now(),
  agentName = agentDisplayName(request.agentId),
): IncomingCallMessage {
  return {
    v: NATIVE_MESSAGE_VERSION,
    type: 'call',
    id: request.id,
    agentId: request.agentId,
    agentName,
    reason: truncate(request.reason, MAX_PUSH_REASON_CHARS),
    urgency: request.urgency === 'critical' ? 'critical' : 'normal',
    createdAt: request.createdAt,
    ringUntil: request.ringUntil,
    sentAt: now,
    answerPath: answerPathFor(request.id),
    declinePath: `/api/calls/${encodeURIComponent(request.id)}/decline`,
  };
}

export function buildCallEndedMessage(
  request: NativeCallRequest,
  now = Date.now(),
  agentName = agentDisplayName(request.agentId),
): CallEndedMessage {
  return {
    v: NATIVE_MESSAGE_VERSION,
    type: 'call-ended',
    id: request.id,
    agentId: request.agentId,
    agentName,
    state: request.state,
    endedAt: request.endedAt ?? now,
    sentAt: now,
  };
}

export function buildTestCallMessage(now = Date.now()): IncomingCallMessage {
  return {
    v: NATIVE_MESSAGE_VERSION,
    type: 'test',
    id: `test_${randomBytes(9).toString('base64url')}`,
    agentId: 'nerve',
    agentName: 'Nerve',
    reason: 'Test call. Answer opens Nerve; nothing else happens.',
    urgency: 'normal',
    createdAt: now,
    ringUntil: now + TEST_RING_MS,
    sentAt: now,
  };
}

export interface MessageDelivery {
  ttlSeconds: number;
  collapseKey: string;
}

/** FCM TTL and collapse key for a message. A `call` never outlives its ring. */
export function deliveryFor(message: NativeMessage, now = Date.now()): MessageDelivery {
  if (message.type === 'call-ended') {
    return { ttlSeconds: CALL_ENDED_TTL_SECONDS, collapseKey: message.id };
  }
  return {
    ttlSeconds: Math.max(1, Math.ceil((message.ringUntil - now) / 1000)),
    collapseKey: message.id,
  };
}
