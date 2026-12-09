import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../../src/log.js';
import fs from 'node:fs';
import path from 'node:path';
import { openFrameLog, redactFrame } from '../../src/protocol/frameLog.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const SECRET = 'the-hermes-key-0123456789';

describe('redact', () => {
  it('replaces secrets in strings and blanks credential-named fields', () => {
    expect(redact(`Bearer ${SECRET}`, [SECRET])).toBe('Bearer [redacted]');
    expect(redact({ token: 'abc', nested: { authorization: 'x', ok: `a${SECRET}b` }, list: [SECRET] }, [SECRET])).toEqual({
      token: '[redacted]', nested: { authorization: '[redacted]', ok: 'a[redacted]b' }, list: ['[redacted]'],
    });
    expect(redact(new Error(`failed with ${SECRET}`), [SECRET])).toEqual({ name: 'Error', message: 'failed with [redacted]' });
  });

  it('replaces a secret before cutting a long string, in plain strings and in errors', () => {
    // Cut first, 8 characters of the secret would stay; replaced first, the string is cut after it
    const padded = `${'p'.repeat(3992)}${SECRET}`;
    for (const out of [redact(padded, [SECRET]) as string, (redact(new Error(padded), [SECRET]) as { message: string }).message]) {
      expect(out).not.toContain(SECRET.slice(0, 8));
      expect(out.length).toBe(4001);
    }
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

describe('openFrameLog', () => {
  it('counts what the file held before toward its limit', async () => {
    const dir = await makeTempDir('framelog-limit');
    try {
      const file = path.join(dir, 'frames.jsonl');
      fs.writeFileSync(file, 'x'.repeat(800));
      const log = openFrameLog(file, [], 1_000);
      log.write('out', 'c', { type: 'event', event: 'tick', payload: { ts: 1, pad: 'y'.repeat(200) } });
      await log.close();
      expect(fs.statSync(file).size).toBeLessThanOrEqual(1_000);
      expect(fs.readFileSync(file, 'utf8')).not.toContain('"tick"');
      // However often the sidecar restarts on the same file, it never passes the limit
      for (let i = 0; i < 5; i++) {
        const again = openFrameLog(file, [], 1_000);
        again.write('out', 'c', { type: 'event', event: 'tick', payload: { ts: i } });
        await again.close();
        expect(fs.statSync(file).size).toBeLessThanOrEqual(1_000);
      }
    } finally {
      await removeDir(dir);
    }
  });
});
