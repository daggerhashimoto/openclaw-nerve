/**
 * The device block a connect request may carry.
 *
 * Nerve's ws-proxy signs one with its ed25519 device identity (server/lib/ws-proxy.ts
 * injectDeviceIdentity, server/lib/device-identity.ts createDeviceBlock). The sidecar accepts it,
 * checks only its shape, and keeps it on the connection. Whether a signature is required, and what
 * an unknown device may do, is HS-10's decision: `verifyDeviceBlock` is the seam it fills, and today
 * it says "unverified" without inventing a policy.
 */

export interface DeviceBlock {
  id: string;
  publicKey: string;
  signature: string;
  signedAt: number;
  nonce: string;
}

export type DeviceVerdict =
  | { status: 'absent' }
  | { status: 'malformed'; reason: string }
  | { status: 'unverified'; device: DeviceBlock }
  | { status: 'verified'; device: DeviceBlock };

const MAX_FIELD = 512;

function shortString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD;
}

/** The device block of connect params, checked for shape only. */
export function parseDeviceBlock(value: unknown): DeviceVerdict {
  if (value === undefined || value === null) return { status: 'absent' };
  if (typeof value !== 'object' || Array.isArray(value)) return { status: 'malformed', reason: 'device must be an object' };
  const block = value as Record<string, unknown>;
  for (const key of ['id', 'publicKey', 'signature', 'nonce'] as const) {
    if (!shortString(block[key])) return { status: 'malformed', reason: `device.${key} must be a string of 1-${MAX_FIELD} characters` };
  }
  if (typeof block.signedAt !== 'number' || !Number.isInteger(block.signedAt) || block.signedAt < 0) {
    return { status: 'malformed', reason: 'device.signedAt must be a non-negative integer' };
  }
  return {
    status: 'unverified',
    device: {
      id: block.id as string,
      publicKey: block.publicKey as string,
      signature: block.signature as string,
      signedAt: block.signedAt,
      nonce: block.nonce as string,
    },
  };
}

/** Context HS-10 needs to verify a signature: what the client asked for, and the nonce it was sent. */
export interface DeviceCheckInput {
  verdict: DeviceVerdict;
  challengeNonce: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: readonly string[];
}

/**
 * Seam for HS-10 (device-block verification and an optional allow-list). Today: no verification,
 * no refusal. The parsed block stays on the connection either way.
 */
export function verifyDeviceBlock(input: DeviceCheckInput): DeviceVerdict {
  return input.verdict;
}
