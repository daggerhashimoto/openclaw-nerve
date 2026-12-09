import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../../src/log.js';
import { redactFrame } from '../../src/protocol/frameLog.js';

const SECRET = 'the-hermes-key-0123456789';

describe('redact', () => {
  it('replaces secrets in strings and blanks credential-named fields', () => {
    expect(redact(`Bearer ${SECRET}`, [SECRET])).toBe('Bearer [redacted]');
    expect(redact({ token: 'abc', nested: { authorization: 'x', ok: `a${SECRET}b` }, list: [SECRET] }, [SECRET])).toEqual({
      token: '[redacted]', nested: { authorization: '[redacted]', ok: 'a[redacted]b' }, list: ['[redacted]'],
    });
    expect(redact(new Error(`failed with ${SECRET}`), [SECRET])).toEqual({ name: 'Error', message: 'failed with [redacted]' });
  });

  it('bounds what it walks', () => {
    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    expect(redact(deep, [])).toEqual({ a: { b: { c: { d: '[…]' } } } });
    expect((redact('x'.repeat(5000), []) as string).length).toBe(4001);
  });
});

describe('createLogger', () => {
  it('drops lines under its level and scrubs the rest', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'info', secrets: [SECRET], sink: (line) => lines.push(line) });
    log.debug('quiet');
    log.info(`connected with ${SECRET}`, { apiKey: 'x', detail: SECRET });
    log.error('boom', { error: new Error(SECRET) });
    expect(lines).toEqual([
      '[hermes-sidecar] info connected with [redacted] {"apiKey":"[redacted]","detail":"[redacted]"}',
      '[hermes-sidecar] error boom {"error":{"name":"Error","message":"[redacted]"}}',
    ]);
  });
});

describe('redactFrame', () => {
  it('keeps a frame\'s shape and blanks its credentials', () => {
    const frame = {
      type: 'req', id: '1', method: 'connect',
      params: { auth: { token: SECRET }, device: { id: 'd', signature: 'sig', nonce: 'n' }, client: { id: 'x' } },
    };
    expect(redactFrame(frame, [SECRET])).toEqual({
      type: 'req', id: '1', method: 'connect',
      params: { auth: { token: '[redacted]' }, device: { id: 'd', signature: '[redacted]', nonce: 'n' }, client: { id: 'x' } },
    });
    expect(redactFrame({ payload: { inputTokens: 3, text: SECRET } }, [SECRET])).toEqual({ payload: { inputTokens: 3, text: '[redacted]' } });
  });
});
