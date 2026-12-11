/**
 * What the Gateway's connect reply says about the requests it will take.
 *
 * The reply (`hello-ok`) carries a `policy`: `maxPayload` is the largest frame the
 * Gateway reads, and `attachments` (omitted by older Gateways) is the largest decoded
 * size of one attachment on `chat.send`. It is a snapshot of the connection, so it is
 * read again on every connect.
 */

/** Largest image the agent loads whatever `maxBytes` is (OpenClaw's agent-hydration cap). */
const IMAGE_HYDRATION_CAP_BYTES = 6 * 1024 * 1024;

/**
 * The Gateway methods this connection was told it may call, from `features.methods` in
 * `hello-ok`. A talkative Gateway lists them on every connect; an older one omits the
 * field. Null means "no list": feature detection then stays off rather than guessing.
 */
/**
 * Whether a connect reply announces the gateway's server capabilities (`features.capabilities`).
 * OpenClaw's gateway does on every operator connect; the field is optional in the protocol.
 */
export function readGatewayAnnouncesCapabilities(hello: unknown): boolean {
  const features = hello && typeof hello === 'object' ? (hello as { features?: unknown }).features : null;
  return !!features && typeof features === 'object' && Array.isArray((features as { capabilities?: unknown }).capabilities);
}

export function readGatewayMethods(hello: unknown): ReadonlySet<string> | null {
  if (!hello || typeof hello !== 'object') return null;
  const features = (hello as { features?: unknown }).features;
  if (!features || typeof features !== 'object') return null;
  const methods = (features as { methods?: unknown }).methods;
  if (!Array.isArray(methods) || !methods.every((method) => typeof method === 'string')) return null;
  return new Set(methods);
}

/**
 * Methods OpenClaw takes without listing them in `features.methods` (its method policy marks them
 * `advertise: false`; checked on OpenClaw 2026.12.2). A list that leaves one of these out says
 * nothing about it, so the list alone never rules them out.
 */
const TAKEN_UNLISTED: ReadonlySet<string> = new Set(['sessions.get', 'sessions.usage', 'sessions.usage.logs']);

/**
 * Whether this connection's Gateway is known not to take one of `names`: it listed its methods at
 * connect and left that one out. Without a list (an older Gateway, or before connect) nothing is
 * known, so this is false and the caller keeps its usual way: make the call and cope with a refusal.
 * A feature asks this to skip a call that can only fail and to hide or explain itself instead.
 */
export function gatewayLacks(methods: ReadonlySet<string> | null | undefined, ...names: string[]): boolean {
  if (!methods) return false;
  return names.some((name) => !methods.has(name) && !TAKEN_UNLISTED.has(name));
}

/** The `code` a Nerve route answers with when what it needs is not there on this Gateway. */
export const GATEWAY_UNSUPPORTED_CODE = 'gateway_unsupported';

/**
 * Whether a Nerve route answered "not available on this gateway": its body carries
 * `code: 'gateway_unsupported'`. The one place the client tells that answer from data and from a
 * failure, and it reads the code only, never the status: a read the page makes on its own gets it
 * with 200 (an answer, and a non-2xx read would log a console error in a page that works), an
 * action the operator asked for gets it with 501 (the action did not happen). See
 * `server/lib/gateway-support.ts`. The client shows it as an unavailable feature, never as an error.
 */
export function isGatewayUnsupported(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as { code?: unknown }).code === GATEWAY_UNSUPPORTED_CODE;
}

export interface GatewayAttachmentPolicy {
  /** Largest decoded size of one attachment. */
  maxBytes: number;
  /** Largest decoded size of one image. */
  maxImageBytes: number;
  /** Largest request frame the Gateway reads, or null when it does not say. */
  maxPayload: number | null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The attachment policy of a connect reply, or null when the Gateway advertises none
 * (an older OpenClaw). A client without a policy keeps the way it sent files before.
 */
export function readGatewayAttachmentPolicy(hello: unknown): GatewayAttachmentPolicy | null {
  if (!hello || typeof hello !== 'object') return null;
  const policy = (hello as { policy?: unknown }).policy;
  if (!policy || typeof policy !== 'object') return null;
  const { attachments, maxPayload } = policy as { attachments?: unknown; maxPayload?: unknown };
  if (!attachments || typeof attachments !== 'object') return null;
  const maxBytes = positiveNumber((attachments as { maxBytes?: unknown }).maxBytes);
  if (maxBytes === null) return null;
  const maxImageBytes = positiveNumber((attachments as { maxImageBytes?: unknown }).maxImageBytes)
    ?? Math.min(maxBytes, IMAGE_HYDRATION_CAP_BYTES);
  return { maxBytes, maxImageBytes, maxPayload: positiveNumber(maxPayload) };
}
