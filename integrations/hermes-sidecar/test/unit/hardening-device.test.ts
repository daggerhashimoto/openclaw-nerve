/**
 * HS-10: device block verification (src/protocol/device.ts) against blocks Nerve's own signing code
 * makes (server/lib/device-identity.ts).
 */
import { createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildSigningPayload } from '../../../../server/lib/device-identity.js';
import {
  buildDeviceAuthPayload,
  DEVICE_SIGNATURE_SKEW_MS,
  parseDeviceBlock,
  verifyDeviceBlock,
  type DeviceCheckInput,
} from '../../src/protocol/device.js';
import { makeDevice, signDevice, type SignInput } from './hardening-signer.js';

const TOKEN = 'test-sidecar-token-0123456789abcdef';
const NONCE = '6c1f8c1e-0a59-4c55-9f0e-1f2d3c4b5a69';
const SCOPES = ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing'];
const SIGNED: SignInput = { clientId: 'openclaw-control-ui', clientMode: 'webchat', role: 'operator', scopes: SCOPES, token: TOKEN, nonce: NONCE };

function input(block: unknown, overrides: Partial<DeviceCheckInput> = {}): DeviceCheckInput {
  return {
    verdict: parseDeviceBlock(block),
    challengeNonce: NONCE,
    clientId: SIGNED.clientId,
    clientMode: SIGNED.clientMode,
    role: SIGNED.role,
    scopes: SIGNED.scopes,
    token: TOKEN,
    ...overrides,
  };
}

describe('the signed payload', () => {
  it('is the one Nerve signs, byte for byte', () => {
    const fields = { deviceId: 'abc', clientId: 'c', clientMode: 'm', role: 'operator', scopes: ['a', 'b'], signedAtMs: 1_700_000_000_000, token: 't', nonce: 'n' };
    expect(buildDeviceAuthPayload(fields)).toBe(buildSigningPayload(fields));
    expect(buildDeviceAuthPayload({ ...fields, token: null })).toBe(buildSigningPayload({ ...fields, token: '' }));
  });
});

describe('verifyDeviceBlock', () => {
  const device = makeDevice();

  it('verifies a block Nerve signed for this nonce and token', () => {
    const block = signDevice(device, SIGNED);
    expect(verifyDeviceBlock(input(block))).toEqual({ status: 'verified', device: block });
  });

  it('keeps the parsed verdict when called without the token (the endpoint\'s call)', () => {
    const block = signDevice(device, SIGNED);
    expect(verifyDeviceBlock(input(block, { token: undefined }))).toEqual({ status: 'unverified', device: block });
    expect(verifyDeviceBlock(input(undefined))).toEqual({ status: 'absent' });
  });

  it('takes a PEM public key as OpenClaw does', () => {
    const pem = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(device.publicKey, 'base64url')]), format: 'der', type: 'spki' })
      .export({ type: 'spki', format: 'pem' }) as string;
    const block = signDevice(device, SIGNED, { publicKey: pem });
    expect(verifyDeviceBlock(input(block)).status).toBe('verified');
  });

  it('rejects a block signed for another connection (a replay)', () => {
    const block = signDevice(device, { ...SIGNED, nonce: 'an-older-challenge' });
    expect(verifyDeviceBlock(input(block))).toMatchObject({ status: 'rejected', reason: 'nonce-mismatch' });
    // The same block, its nonce rewritten to this connection's: the signature no longer holds
    expect(verifyDeviceBlock(input({ ...block, nonce: NONCE }))).toMatchObject({ status: 'rejected', reason: 'signature' });
  });

  it('rejects a stale or future signature', () => {
    const now = Date.now();
    for (const signedAt of [now - DEVICE_SIGNATURE_SKEW_MS - 1, now + DEVICE_SIGNATURE_SKEW_MS + 1]) {
      expect(verifyDeviceBlock(input(signDevice(device, { ...SIGNED, signedAt }), { now }))).toMatchObject({ status: 'rejected', reason: 'stale' });
    }
    expect(verifyDeviceBlock(input(signDevice(device, { ...SIGNED, signedAt: now - DEVICE_SIGNATURE_SKEW_MS }), { now })).status).toBe('verified');
  });

  it('rejects a forged signature, another device\'s key, and a changed field', () => {
    const other = makeDevice();
    const block = signDevice(device, SIGNED);
    // Signed by another key but claiming this device
    expect(verifyDeviceBlock(input(signDevice(other, SIGNED, { id: device.id, publicKey: device.publicKey })))).toMatchObject({ status: 'rejected', reason: 'signature' });
    // This device's key under another id
    expect(verifyDeviceBlock(input({ ...block, id: other.id }))).toMatchObject({ status: 'rejected', reason: 'id-mismatch' });
    // Every signed field counts
    for (const changed of [{ clientId: 'other' }, { clientMode: 'cli' }, { role: 'node' }, { scopes: ['operator.admin'] }, { token: `${TOKEN}x` }]) {
      expect(verifyDeviceBlock(input(block, changed))).toMatchObject({ status: 'rejected', reason: 'signature' });
    }
    expect(verifyDeviceBlock(input({ ...block, signature: 'A'.repeat(86) }))).toMatchObject({ status: 'rejected', reason: 'signature' });
    expect(verifyDeviceBlock(input({ ...block, signature: `${block.signature}=` }))).toMatchObject({ status: 'rejected', reason: 'signature' });
  });

  it('rejects a malformed block and a key that is not ed25519', () => {
    expect(verifyDeviceBlock(input({ id: 'x', signature: 42 }))).toEqual({ status: 'rejected', reason: 'malformed' });
    const block = signDevice(device, SIGNED);
    expect(verifyDeviceBlock(input({ ...block, publicKey: 'not-a-key' }))).toMatchObject({ status: 'rejected', reason: 'public-key' });
    expect(verifyDeviceBlock(input({ ...block, publicKey: Buffer.alloc(33).toString('base64url') }))).toMatchObject({ status: 'rejected', reason: 'public-key' });
  });
});
