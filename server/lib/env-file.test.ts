import dotenv from 'dotenv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { upsertEnvContent, writeEnvKey } from './env-file.js';

describe('upsertEnvContent', () => {
  it('updates existing keys while preserving comments/order', () => {
    const input = [
      '# Header',
      'OPENAI_API_KEY=old',
      '',
      'REPLICATE_API_TOKEN=abc',
      '',
    ].join('\n');

    const out = upsertEnvContent(input, 'OPENAI_API_KEY', 'new');

    expect(out).toContain('# Header\n');
    expect(out).toContain('OPENAI_API_KEY=new\n');
    expect(out).toContain('REPLICATE_API_TOKEN=abc\n');
  });

  it('preserves CRLF line endings when present', () => {
    const input = 'FOO=1\r\nBAR=2\r\n';
    const out = upsertEnvContent(input, 'BAR', '9');

    expect(out).toBe('FOO=1\r\nBAR=9\r\n');
  });

  it('appends missing keys and ensures trailing newline', () => {
    const out = upsertEnvContent('FOO=1', 'BAR', '2');
    expect(out).toBe('FOO=1\nBAR=2\n');
  });

  it('rejects multi-line env values', () => {
    expect(() => upsertEnvContent('FOO=1\n', 'BAR', 'x\ny')).toThrow(
      'Invalid env value for BAR: multi-line values are not supported',
    );
  });

  it('quotes values containing #, quotes, or whitespace so dotenv preserves them verbatim', () => {
    const cases = [
      ['HASH_KEY', 'sk-secret#not-a-comment'],
      ['SPACE_KEY', 'value with spaces'],
      ['DOUBLE_QUOTE_KEY', 'abc"def#123'],
      ['SINGLE_QUOTE_KEY', "abc'def#123"],
      ['BOTH_QUOTES_KEY', `a'b"c#123`],
    ] as const;

    let content = '';
    for (const [key, value] of cases) {
      content = upsertEnvContent(content, key, value);
    }

    const parsed = dotenv.parse(content);
    for (const [key, value] of cases) {
      expect(parsed[key]).toBe(value);
    }
  });

  it('refuses a value it cannot quote losslessly instead of corrupting it', () => {
    expect(() => upsertEnvContent('', 'KEY', `a'b"c\`d`)).toThrow(/cannot contain/);
  });
});

describe('writeEnvKey', () => {
  it('serializes concurrent writes to avoid lost updates', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-env-test-'));
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, 'OPENAI_API_KEY=old\n', 'utf8');

    await Promise.all([
      writeEnvKey('OPENAI_API_KEY', 'new', envPath),
      writeEnvKey('REPLICATE_API_TOKEN', 'r8_xxx', envPath),
      writeEnvKey('NERVE_LANGUAGE', 'tr', envPath),
    ]);

    const final = fs.readFileSync(envPath, 'utf8');
    expect(final).toContain('OPENAI_API_KEY=new\n');
    expect(final).toContain('REPLICATE_API_TOKEN=r8_xxx\n');
    expect(final).toContain('NERVE_LANGUAGE=tr\n');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes atomically with 0600 permissions and leaves no temp files behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-env-perm-'));
    const envPath = path.join(dir, '.env');

    try {
      await writeEnvKey('OPENAI_API_KEY', 'sk-live#hash', envPath);
      expect(dotenv.parse(fs.readFileSync(envPath, 'utf8')).OPENAI_API_KEY).toBe('sk-live#hash');

      if (process.platform !== 'win32') {
        expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
        fs.chmodSync(envPath, 0o644);
        await writeEnvKey('REPLICATE_API_TOKEN', 'r8_next', envPath);
        expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
      }

      expect(fs.readdirSync(dir)).toEqual(['.env']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
