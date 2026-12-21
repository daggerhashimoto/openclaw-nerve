/** Tests for session signing, cookie parsing, and password verification. */
import { describe, it, expect } from 'vitest';
import { createSession, hashPassword, parseSessionCookie, verifyPassword, verifySession } from './session.js';

describe('parseSessionCookie', () => {
  it('returns null instead of throwing URIError on malformed percent-encoding', () => {
    expect(() => parseSessionCookie('nerve_session_3080=%E0%A4%A', 'nerve_session_3080')).not.toThrow();
    expect(parseSessionCookie('nerve_session_3080=%E0%A4%A', 'nerve_session_3080')).toBeNull();
  });

  it('decodes valid session cookies', () => {
    const token = createSession('secret-key', 60_000);
    const header = `other=1; nerve_session_3080=${encodeURIComponent(token)}; foo=bar`;
    const parsed = parseSessionCookie(header, 'nerve_session_3080');
    expect(parsed).toBe(token);
    expect(verifySession(parsed!, 'secret-key')).not.toBeNull();
  });
});

describe('verifyPassword', () => {
  it('verifies a valid scrypt hash', async () => {
    const hash = await hashPassword('correct-horse-battery-staple');
    await expect(verifyPassword('correct-horse-battery-staple', hash)).resolves.toBe(true);
    await expect(verifyPassword('wrong-password', hash)).resolves.toBe(false);
  });

  it('returns false instead of throwing RangeError on truncated or malformed stored keys', async () => {
    await expect(verifyPassword('pass', 'deadbeef:1234')).resolves.toBe(false);
    await expect(verifyPassword('pass', 'deadbeef:' + 'a'.repeat(126))).resolves.toBe(false);
    await expect(verifyPassword('pass', 'deadbeef:' + 'z'.repeat(128))).resolves.toBe(false);
    await expect(verifyPassword('pass', 'deadbeef:abcd:extra')).resolves.toBe(false);
    await expect(verifyPassword('pass', 'not-a-valid-hash')).resolves.toBe(false);
  });
});
