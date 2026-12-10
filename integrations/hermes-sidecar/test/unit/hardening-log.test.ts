/**
 * HS-10: what the logger and the scrubbers (src/log.ts) catch beyond the plain secrets: encoded
 * secrets, echoed auth headers, credential-named fields, and forged lines.
 */
import { describe, expect, it } from 'vitest';
import { createLogger, redact, scrubSecrets } from '../../src/log.js';

const KEY = 'hermes+key/with=specials-0123456789';
const TOKEN = 'test-sidecar-token-0123456789abcdef';

function logged(message: string, fields?: Record<string, unknown>): string {
  const lines: string[] = [];
  createLogger({ secrets: [KEY, TOKEN], sink: (line) => lines.push(line) }).warn(message, fields);
  expect(lines).toHaveLength(1);
  return lines[0];
}

describe('redact and scrubSecrets', () => {
  it('replace a secret URL-encoded, as a query string or path would hold it', () => {
    const encoded = encodeURIComponent(KEY);
    expect(encoded).not.toBe(KEY);
    expect(redact(`GET /x?key=${encoded}`, [KEY])).toBe('GET /x?key=[redacted]');
    expect(scrubSecrets(`a ${KEY} b ${encoded}`, [KEY])).toBe('a [redacted] b [redacted]');
  });

  it('scrubSecrets cuts nothing, for text that goes to a client whole', () => {
    const long = `${'x'.repeat(10_000)}${TOKEN}`;
    expect(scrubSecrets(long, [TOKEN])).toBe(`${'x'.repeat(10_000)}[redacted]`);
    expect((redact(long, [TOKEN]) as string).length).toBe(4001);
  });

  it('blank credential fields under any usual spelling, and keep counters', () => {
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
  it('replaces what follows Bearer or Basic in a log line, and leaves prose alone', () => {
    expect(logged('upstream said: Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123')).toBe('[hermes-sidecar] warn upstream said: Authorization: Bearer [redacted]');
    expect(logged('x', { echoed: 'basic   dXNlcjpwYXNzd29yZDEyMzQ1Njc4' })).toBe('[hermes-sidecar] warn x {"echoed":"basic   [redacted]"}');
    expect(logged('Basic setup is done; Bearer token missing')).toBe('[hermes-sidecar] warn Basic setup is done; Bearer token missing');
  });

  it('writes one line per call: a newline in the message cannot forge another', () => {
    expect(logged(`refused\n[hermes-sidecar] info client connected ${TOKEN}\u2028x`, { reason: 'a\nb' }))
      .toBe('[hermes-sidecar] warn refused\\n[hermes-sidecar] info client connected [redacted]\\u2028x {"reason":"a\\nb"}');
  });
});
