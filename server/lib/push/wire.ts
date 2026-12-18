/**
 * Shared Web Push wire constants and message shapes.
 *
 * Pure TypeScript with no Node or DOM globals so it compiles under the server,
 * app and service-worker tsconfigs. Sender-side validation stays in
 * `server/lib/push/payload.ts`; the worker parses messages in `src/sw/push.ts`.
 * See docs/PWA.md ("Web push") for the full contract.
 * @module
 */

export const PUSH_PAYLOAD_VERSION = 1;

export const PUSH_KINDS = ['call', 'notice', 'call-cancel'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

export const CALL_ACTION_ANSWER = 'answer';
export const CALL_ACTION_DECLINE = 'decline';
/** Action ids the worker understands for `kind: 'call'`. */
export const CALL_ACTIONS = [CALL_ACTION_ANSWER, CALL_ACTION_DECLINE] as const;
export type CallAction = (typeof CALL_ACTIONS)[number];

export interface PushAction {
  /** Machine id, delivered back to the app on click (`answer`, `decline`, ...). */
  action: string;
  /** Button label. */
  title: string;
}

export interface PushWireMessageBase {
  kind: PushKind;
  title: string;
  body: string;
  tag: string;
  url: string;
  data?: Record<string, unknown>;
  actions?: PushAction[];
}

/** The JSON the server builds and sends; requires the wire version and server time. */
export interface PushWireMessage extends PushWireMessageBase {
  v: typeof PUSH_PAYLOAD_VERSION;
  /** Server time (ms since epoch) the message was built. */
  sentAt: number;
}

/** The JSON the worker accepts; tolerates any numeric version and an optional server time. */
export interface PushMessage extends PushWireMessageBase {
  v: number;
  sentAt?: number;
}
