/**
 * HS-10: what the logger and the client scrubber (`redact`, src/log.ts) catch beyond the plain
 * secrets: encoded secrets, echoed auth headers, credential-named fields, and forged lines.
 */
import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../../src/log.js';

const KEY = 'hermes+key/with=specials-0123456789';
const TOKEN = 'test-sidecar-token-0123456789abcdef';

describe('redact', () => {
  it('replaces a secret URL-encoded, as a query string or path would hold it', () => {
    const encoded = encodeURIComponent(KEY);
    expect(encoded).not.toBe(KEY);
    expect(redact(`GET /x?key=${encoded}`, [KEY])).toBe('GET /x?key=[redacted]');
  });

  it('replaces what follows Bearer or Basic, and leaves prose alone', () => {
    expect(redact('upstream said: Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123', [])).toBe('upstream said: Authorization: Bearer [redacted]');
    expect(redact('basic   dXNlcjpwYXNzd29yZDEyMzQ1Njc4', [])).toBe('basic   [redacted]');
    expect(redact('Basic setup is done; Bearer token missing', [])).toBe('Basic setup is done; Bearer token missing');
  });

  it('blanks credential fields under any usual spelling, and keeps counters', () => {
    expect(redact({
      Cookie: 'a', 'set-cookie': 'b', 'x-api-key': 'c', accessToken: 'd', refresh_token: 'e', client_secret: 'f',
      privateKeyPem: 'g', deviceToken: 'h', inputTokens: 3, sessionKey: 'agent:hermes:main', idempotencyKey: 'k',
    }, [])).toEqual({
      Cookie: '[redacted]', 'set-cookie': '[redacted]', 'x-api-key': '[redacted]', accessToken: '[redacted]', refresh_token: '[redacted]',
      client_secret: '[redacted]', privateKeyPem: '[redacted]', deviceToken: '[redacted]', inputTokens: 3, sessionKey: 'agent:hermes:main', idempotencyKey: 'k',
    });
  });
});

describe('createLogger', () => {
  it('writes one line per call: a newline in the message cannot forge another', () => {
    const lines: string[] = [];
    const log = createLogger({ secrets: [KEY, TOKEN], sink: (line) => lines.push(line) });
    log.warn(`refused\n[hermes-sidecar] info client connected ${TOKEN}\u2028x`, { reason: 'a\nb' });
    expect(lines).toEqual(['[hermes-sidecar] warn refused\\n[hermes-sidecar] info client connected [redacted]\\u2028x {"reason":"a\\nb"}']);
  });
});
