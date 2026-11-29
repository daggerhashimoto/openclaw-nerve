/** Tests for native push payload sealing. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decodePayloadKey, openPayload, sealPayload } from './crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// The Android app's unit test decrypts the same vector (PayloadCryptoTest.kt).
const vectorPath = path.resolve(here, '../../../android/app/src/test/resources/sealed-call-vector.json');

interface Vector {
  key: string;
  deviceId: string;
  plaintext: string;
  data: { nerve: string; d: string; n: string; c: string };
}

describe('native push crypto', () => {
  it('round-trips a payload bound to the device id', () => {
    const key = randomBytes(32);
    const sealed = sealPayload(key, 'dev_abcdefgh', '{"hello":"wörld"}');
    expect(openPayload(key, 'dev_abcdefgh', sealed)).toBe('{"hello":"wörld"}');
  });

  it('rejects a payload opened for another device or with another key', () => {
    const key = randomBytes(32);
    const sealed = sealPayload(key, 'dev_abcdefgh', 'secret');
    expect(() => openPayload(key, 'dev_otherdev1', sealed)).toThrow();
    expect(() => openPayload(randomBytes(32), 'dev_abcdefgh', sealed)).toThrow();
  });

  it('uses a fresh nonce for every seal', () => {
    const key = randomBytes(32);
    const a = sealPayload(key, 'dev_abcdefgh', 'same');
    const b = sealPayload(key, 'dev_abcdefgh', 'same');
    expect(a.n).not.toBe(b.n);
    expect(a.c).not.toBe(b.c);
  });

  it('matches the vector the Android app decrypts', () => {
    const vector = JSON.parse(fs.readFileSync(vectorPath, 'utf8')) as Vector;
    const key = decodePayloadKey(vector.key);
    expect(key).not.toBeNull();
    const nonce = Buffer.from(vector.data.n, 'base64url');
    const sealed = sealPayload(key!, vector.deviceId, vector.plaintext, nonce);
    expect(sealed).toEqual({ n: vector.data.n, c: vector.data.c });
    expect(openPayload(key!, vector.data.d, vector.data)).toBe(vector.plaintext);
  });

  it('accepts only 32-byte base64 or base64url keys', () => {
    const key = randomBytes(32);
    expect(decodePayloadKey(key.toString('base64'))?.equals(key)).toBe(true);
    expect(decodePayloadKey(key.toString('base64url'))?.equals(key)).toBe(true);
    expect(decodePayloadKey(randomBytes(16).toString('base64'))).toBeNull();
    expect(decodePayloadKey('not base64 at all!')).toBeNull();
    expect(decodePayloadKey('')).toBeNull();
  });
});
