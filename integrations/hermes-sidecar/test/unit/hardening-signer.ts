/**
 * Security test helper: device blocks signed the way Nerve's server signs them.
 *
 * The keys are made here (Nerve's getDeviceIdentity would write one under the user's home), and the
 * payload and signature come from Nerve's own server/lib/device-identity.ts, so a test that passes
 * proves the sidecar reads what Nerve really signs.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { buildSigningPayload, signPayload } from '../../../../server/lib/device-identity.js';

export interface TestDevice {
  id: string;
  publicKey: string;
  privateKeyPem: string;
}

/** A new ed25519 identity, made the way device-identity.ts makes one. */
export function makeDevice(): TestDevice {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return {
    id: createHash('sha256').update(raw).digest('hex'),
    publicKey: Buffer.from(raw).toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

export interface SignInput {
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  token: string;
  nonce: string;
  signedAt?: number;
}

/** The `device` block of a connect request, as createDeviceBlock builds it. */
export function signDevice(device: TestDevice, input: SignInput, overrides: Partial<{ id: string; publicKey: string; nonce: string }> = {}) {
  const signedAt = input.signedAt ?? Date.now();
  const payload = buildSigningPayload({
    deviceId: overrides.id ?? device.id,
    clientId: input.clientId,
    clientMode: input.clientMode,
    role: input.role,
    scopes: input.scopes,
    signedAtMs: signedAt,
    token: input.token,
    nonce: input.nonce,
  });
  return {
    id: overrides.id ?? device.id,
    publicKey: overrides.publicKey ?? device.publicKey,
    signature: signPayload(device.privateKeyPem, payload),
    signedAt,
    nonce: overrides.nonce ?? input.nonce,
  };
}
