/**
 * Web push contract shared by the service worker and the app.
 *
 * Pure types and constants with no DOM or worker globals, so it compiles under
 * both the app and the worker tsconfig. The server defines the sender side in
 * `server/lib/push/payload.ts`; a unit test keeps the constants in sync.
 * Full description: docs/PWA.md ("Web push").
 */

export const PUSH_PAYLOAD_VERSION = 1;

export const PUSH_KINDS = ['call', 'notice', 'call-cancel'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

export interface PushAction {
  action: string;
  title: string;
}

/** The JSON body the server sends and the worker receives. */
export interface PushMessage {
  v: number;
  kind: PushKind;
  title: string;
  body: string;
  /** Per call: `call:<callId>`. A same-tag push replaces; `call-cancel` closes. */
  tag: string;
  /** Same-origin path opened on click. */
  url: string;
  /** For `call`: `{ callId, expiresAt, ...opaque }`. */
  data?: Record<string, unknown>;
  actions?: PushAction[];
  sentAt?: number;
}

/**
 * Message the worker posts to an open Nerve window on `notificationclick`.
 * The app applies it in place instead of reloading.
 */
export const PUSH_ACTION_MESSAGE_TYPE = 'nerve:push-action';

export interface PushActionMessage {
  type: typeof PUSH_ACTION_MESSAGE_TYPE;
  /** `answer` / `decline` for calls, the custom action id, or `default` for a body click. */
  action: string;
  kind: PushKind;
  tag: string;
  /** Present for `kind: 'call'`. */
  callId?: string;
  /** The absolute URL the worker would have opened (carries `?call=&action=`). */
  url: string;
  data?: Record<string, unknown>;
}

/** Query parameters the worker adds to the opened URL for a call. */
export const CALL_QUERY_PARAM = 'call';
export const CALL_ACTION_QUERY_PARAM = 'action';

export const CALL_ACTION_ANSWER = 'answer';
export const CALL_ACTION_DECLINE = 'decline';
