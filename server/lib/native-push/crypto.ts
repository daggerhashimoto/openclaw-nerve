/**
 * End-to-end payload sealing for native push.
 *
 * Google relays FCM messages, so the call reason must not travel in clear. At
 * registration the app sends a random 256-bit key over the tailnet; every push
 * is sealed with AES-256-GCM under that key, with the device id as associated
 * data so a sealed payload only opens for the device it was made for.
 *
 * Wire format (all base64url without padding): nonce `n` (12 bytes) and `c`,
 * the ciphertext followed by the 16-byte GCM tag. That is what
 * `javax.crypto.Cipher("AES/GCM/NoPadding")` reads and writes on Android.
 * @module
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const PAYLOAD_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SealedPayload {
  /** Nonce, base64url. */
  n: string;
  /** Ciphertext + tag, base64url. */
  c: string;
}

/** Decode a client-supplied key (base64 or base64url). Null unless exactly 32 bytes. */
export function decodePayloadKey(value: string): Buffer | null {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const key = Buffer.from(normalized, 'base64');
  return key.length === PAYLOAD_KEY_BYTES ? key : null;
}

export function sealPayload(
  key: Buffer,
  associatedData: string,
  plaintext: string,
  nonce: Buffer = randomBytes(NONCE_BYTES),
): SealedPayload {
  if (key.length !== PAYLOAD_KEY_BYTES) throw new Error('Payload key must be 32 bytes');
  if (nonce.length !== NONCE_BYTES) throw new Error('Nonce must be 12 bytes');
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { n: nonce.toString('base64url'), c: body.toString('base64url') };
}

/** Inverse of {@link sealPayload}. Throws when the key, data or tag don't match. */
export function openPayload(key: Buffer, associatedData: string, sealed: SealedPayload): string {
  const nonce = Buffer.from(sealed.n, 'base64url');
  const body = Buffer.from(sealed.c, 'base64url');
  if (nonce.length !== NONCE_BYTES || body.length < TAG_BYTES) throw new Error('Malformed sealed payload');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
}
