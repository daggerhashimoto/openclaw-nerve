/**
 * Safe .env upsert helper with per-file mutex serialization.
 *
 * Prevents concurrent read-modify-write races and preserves existing line endings.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withMutex } from './mutex.js';

const DEFAULT_ENV_PATH = path.resolve(process.cwd(), '.env');
const ENV_KEY_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const NEEDS_QUOTING_RE = /[#'"`\s]/;

function detectLineEnding(content: string): '\n' | '\r\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function formatEnvValue(value: string): string {
  if (!NEEDS_QUOTING_RE.test(value)) {
    return value;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  if (!value.includes('"') && !/\\[nr]/.test(value)) {
    return `"${value}"`;
  }
  if (!value.includes('`')) {
    return `\`${value}\``;
  }
  throw new Error('Invalid env value: cannot contain single, double and backtick quotes together');
}

/** Pure content upsert helper (used by file writer + tests). */
export function upsertEnvContent(content: string, key: string, value: string): string {
  const envKey = key.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
    throw new Error(`Invalid env key: ${key}`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid env value for ${envKey}: multi-line values are not supported`);
  }

  const formattedValue = formatEnvValue(value);
  const eol = detectLineEnding(content);
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];

  // split(/\r?\n/) leaves a trailing empty entry when file ends with newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let found = false;
  const updated = lines.map((line) => {
    const match = line.match(ENV_KEY_RE);
    if (!match) return line;

    if (match[1] === envKey) {
      found = true;
      return `${envKey}=${formattedValue}`;
    }

    return line;
  });

  if (!found) {
    updated.push(`${envKey}=${formattedValue}`);
  }

  return `${updated.join(eol)}${eol}`;
}

function writePrivateFileAtomically(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Preserve the original write failure.
    }
    throw err;
  }
}

/**
 * Upsert a key/value into an env file with a keyed mutex for race-free writes.
 */
export async function writeEnvKey(
  key: string,
  value: string,
  envPath = DEFAULT_ENV_PATH,
): Promise<void> {
  const mutexKey = `env-file:${envPath}`;

  await withMutex(mutexKey, async () => {
    let content = '';
    try {
      content = fs.readFileSync(envPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    const next = upsertEnvContent(content, key, value);
    fs.mkdirSync(path.dirname(envPath), { recursive: true });
    writePrivateFileAtomically(envPath, next);
  });
}
