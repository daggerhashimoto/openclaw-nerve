/**
 * The device block a connect request may carry, and its verification (HS-10).
 *
 * Nerve's server signs one with its ed25519 device identity on every connect it makes: its /ws proxy
 * for the browser (server/lib/ws-proxy.ts injectDeviceIdentity) and its own gateway RPC client
 * (server/lib/gateway-rpc.ts buildConnectParams), both through server/lib/device-identity.ts
 * createDeviceBlock. What is signed is OpenClaw's v2 device-auth payload:
 *
 *   v2|<device id>|<client.id>|<client.mode>|<role>|<scopes joined by ",">|<signedAt ms>|<auth.token>|<nonce>
 *
 * signed with the device's private key, sent base64url; `publicKey` is the raw 32-byte key in
 * base64url and `id` the hex SHA-256 of those 32 bytes. An OpenClaw gateway checks it in this order
 * (2026.12.2, gateway connect handling): the id matches the key, `signedAt` is within 2 minutes of
 * its clock, the nonce is the one its `connect.challenge` sent this connection, and the signature
 * holds over the v3 payload (which adds `client.platform` and `client.deviceFamily`) or the v2 one.
 * The sidecar does the same with Node's crypto, v2 only: Nerve signs v2, and the connect request the
 * sidecar keeps has no platform or device family to rebuild v3 from.
 *
 * Binding the signature to this connection's nonce is what makes a captured connect frame useless on
 * another connection. Which devices may connect is the hardening's policy (hardening.ts).
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export interface DeviceBlock {
  id: string;
  publicKey: string;
  signature: string;
  signedAt: number;
  nonce: string;
}

/** Why a device block did not verify. Logged for the operator; the client is told less (hardening.ts). */
export type DeviceRejection =
  | 'malformed'
  | 'public-key'
  | 'id-mismatch'
  | 'stale'
  | 'nonce-mismatch'
  | 'signature';

export type DeviceVerdict =
  | { status: 'absent' }
  | { status: 'malformed'; reason: string }
  | { status: 'unverified'; device: DeviceBlock }
  | { status: 'verified'; device: DeviceBlock }
  | { status: 'rejected'; reason: DeviceRejection; device?: DeviceBlock };

const MAX_FIELD = 512;

/** How far `signedAt` may be from the sidecar's clock, either way (OpenClaw's DEVICE_SIGNATURE_SKEW_MS). */
export const DEVICE_SIGNATURE_SKEW_MS = 120_000;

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

/** Context to verify a signature: what the client asked for, and the nonce it was sent. */
export interface DeviceCheckInput {
  verdict: DeviceVerdict;
  challengeNonce: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: readonly string[];
  /**
   * The `auth.token` of the connect, which the v2 payload signs. The endpoint calls this before
   * `admitConnect` without it, and that call keeps the parsed verdict; `admitConnect` calls it again
   * with the token (it has already matched) and records the result on the connection.
   */
  token?: string | null;
  /** The clock (tests). */
  now?: number;
}

/** OpenClaw's v2 device-auth payload (packages/gateway-client/src/device-auth.ts buildDeviceAuthPayload). */
export function buildDeviceAuthPayload(input: {
  deviceId: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: readonly string[];
  signedAtMs: number;
  token: string | null;
  nonce: string;
}): string {
  return ['v2', input.deviceId, input.clientId, input.clientMode, input.role, input.scopes.join(','), String(input.signedAtMs), input.token ?? '', input.nonce].join('|');
}

/** The DER prefix of an ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Decode strict base64url (no padding, no other alphabet); null when it is not. */
function base64url(text: string): Buffer | null {
  if (!BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

/** The raw 32-byte ed25519 key and its KeyObject from a base64url raw key or a PEM; null otherwise. */
export function readEd25519PublicKey(publicKey: string): { raw: Buffer; key: KeyObject } | null {
  try {
    if (publicKey.includes('BEGIN')) {
      const key = createPublicKey(publicKey);
      if (key.asymmetricKeyType !== 'ed25519') return null;
      const der = key.export({ type: 'spki', format: 'der' });
      if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) return null;
      return { raw: Buffer.from(der.subarray(ED25519_SPKI_PREFIX.length)), key };
    }
    const raw = base64url(publicKey);
    if (!raw || raw.length !== 32) return null;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    return { raw, key };
  } catch {
    return null;
  }
}

/** A device id: the hex SHA-256 of the raw public key (OpenClaw deriveDeviceIdFromPublicKey). */
export function deviceIdOf(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Verify a device block against this connection. Without `input.token` (the endpoint's call before
 * `admitConnect`) the parsed verdict is kept as it is. With it: `verified`, or `rejected` with the
 * first check that failed, in OpenClaw's order. An absent block stays absent.
 */
export function verifyDeviceBlock(input: DeviceCheckInput): DeviceVerdict {
  const { verdict } = input;
  if (input.token === undefined) return verdict;
  if (verdict.status === 'absent') return verdict;
  if (verdict.status === 'malformed') return { status: 'rejected', reason: 'malformed' };
  if (verdict.status === 'rejected') return verdict;
  const device = verdict.device;
  const reject = (reason: DeviceRejection): DeviceVerdict => ({ status: 'rejected', reason, device });
  const key = readEd25519PublicKey(device.publicKey);
  if (!key) return reject('public-key');
  if (deviceIdOf(key.raw) !== device.id) return reject('id-mismatch');
  const now = input.now ?? Date.now();
  if (Math.abs(now - device.signedAt) > DEVICE_SIGNATURE_SKEW_MS) return reject('stale');
  const nonce = device.nonce.trim();
  if (!nonce || nonce !== input.challengeNonce) return reject('nonce-mismatch');
  const signature = base64url(device.signature);
  if (!signature || signature.length !== 64) return reject('signature');
  const payload = buildDeviceAuthPayload({
    deviceId: device.id,
    clientId: input.clientId,
    clientMode: input.clientMode,
    role: input.role,
    scopes: input.scopes,
    signedAtMs: device.signedAt,
    token: input.token,
    nonce,
  });
  let ok = false;
  try {
    ok = verify(null, Buffer.from(payload, 'utf8'), key.key, signature);
  } catch {
    ok = false;
  }
  return ok ? { status: 'verified', device } : reject('signature');
}
