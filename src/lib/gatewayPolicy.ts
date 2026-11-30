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
