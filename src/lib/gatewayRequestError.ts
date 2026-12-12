/**
 * A request the gateway answered with a refusal (`ok: false`). A dropped socket or a timeout is a
 * plain `Error` instead, so a caller can tell "the gateway said no, and why" from "the request never
 * got an answer". The gateway's `code` and `details` come along: a refusal such as
 * `AGENT_RUNTIME_RESTRICTED` carries what the caller needs to recover from it.
 */
export class GatewayRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;

  constructor(message: string, code?: string, details?: unknown, retry?: { retryable?: boolean; retryAfterMs?: number }) {
    super(message);
    this.name = 'GatewayRequestError';
    if (code !== undefined) this.code = code;
    if (details !== undefined) this.details = details;
    if (typeof retry?.retryable === 'boolean') this.retryable = retry.retryable;
    const delay = retry?.retryAfterMs;
    if (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0) this.retryAfterMs = delay;
  }
}

/** Whether `err` is a gateway refusal rather than a transport failure. */
export function isGatewayRefusal(err: unknown): err is GatewayRequestError {
  return err instanceof GatewayRequestError;
}

/** A busy gateway hasn't asked the client to try another model or transport. */
export function isGatewayBusy(err: unknown): boolean {
  return isGatewayRefusal(err) && (err.retryAfterMs !== undefined || err.retryable === true);
}
