/**
 * OpenClaw gateway protocol v4 frames: what goes over the socket, and the parse of an inbound one.
 *
 * Every inbound frame is untrusted. `parseInboundFrame` accepts only a request frame with a short
 * id and a well-formed method name, and hands back its params as an object (or an empty one).
 */

export interface RequestFrame {
  type: 'req';
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export interface ErrorShape {
  code: string;
  message: string;
  details?: unknown;
  retryable?: boolean;
  retryAfterMs?: number;
}

export interface ResponseFrame {
  type: 'res';
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: ErrorShape;
}

export interface EventFrame {
  type: 'event';
  event: string;
  payload?: unknown;
  seq?: number;
}

export type OutboundFrame = ResponseFrame | EventFrame;

/** Error codes the sidecar answers with. Nerve matches some by text, so keep messages stable. */
export const ErrorCodes = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  UNAVAILABLE: 'UNAVAILABLE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** An error a method handler throws to answer its request with `ok: false`. */
export class MethodError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly retryable?: boolean;
  /** How long to wait before sending the request again (ErrorShape.retryAfterMs). */
  readonly retryAfterMs?: number;
  constructor(code: ErrorCode, message: string, options: { details?: unknown; retryable?: boolean; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'MethodError';
    this.code = code;
    this.details = options.details;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }

  toShape(): ErrorShape {
    return {
      code: this.code,
      message: this.message || this.code,
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.retryable !== undefined ? { retryable: this.retryable } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

/**
 * The answer to a method this gateway does not have. The text is exact: Nerve's fallbacks
 * (gateway-usage.ts, execApprovals.ts, models.list) recognise an unsupported method by it.
 */
export function unknownMethodError(method: string): MethodError {
  return new MethodError(ErrorCodes.INVALID_REQUEST, `unknown method: ${method}`);
}

export function invalidRequest(message: string): MethodError {
  return new MethodError(ErrorCodes.INVALID_REQUEST, message);
}

const MAX_ID_LENGTH = 128;
const MAX_METHOD_LENGTH = 128;
const METHOD_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export type InboundParse =
  | { ok: true; frame: RequestFrame }
  | { ok: false; id: string | null; reason: string };

/** Parse one inbound text frame. Only request frames are taken; anything else is refused. */
export function parseInboundFrame(raw: string): InboundParse {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, id: null, reason: 'frame is not valid JSON' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, id: null, reason: 'frame must be a JSON object' };
  }
  const frame = value as Record<string, unknown>;
  const id = typeof frame.id === 'string' && frame.id.length > 0 && frame.id.length <= MAX_ID_LENGTH ? frame.id : null;
  if (frame.type !== 'req') return { ok: false, id, reason: 'only request frames are accepted' };
  if (!id) return { ok: false, id: null, reason: 'request id must be a string of 1-128 characters' };
  const method = frame.method;
  if (typeof method !== 'string' || method.length > MAX_METHOD_LENGTH || !METHOD_RE.test(method)) {
    return { ok: false, id, reason: 'request method is missing or malformed' };
  }
  const params = frame.params;
  if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
    return { ok: false, id, reason: 'request params must be an object' };
  }
  return { ok: true, frame: { type: 'req', id, method, params: (params ?? {}) as Record<string, unknown> } };
}

export function okResponse(id: string, payload: unknown): ResponseFrame {
  return payload === undefined ? { type: 'res', id, ok: true } : { type: 'res', id, ok: true, payload };
}

export function errorResponse(id: string, error: ErrorShape): ResponseFrame {
  return { type: 'res', id, ok: false, error };
}
