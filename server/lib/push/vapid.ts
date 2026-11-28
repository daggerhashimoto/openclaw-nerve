/**
 * VAPID keypair for web push.
 *
 * Resolution order:
 * 1. `NERVE_VAPID_PUBLIC_KEY` + `NERVE_VAPID_PRIVATE_KEY` (+ optional
 *    `NERVE_VAPID_SUBJECT`) from the environment. Both keys are required
 *    together; a half-configured pair is an error, never a silent fallback to
 *    a generated key (that would orphan every existing subscription).
 * 2. `${NERVE_DATA_DIR:-~/.nerve}/push/vapid.json`, generated on first use
 *    and persisted with mode 0600.
 *
 * A subscription is bound to the public key it was created with, so the key
 * must stay stable. The subscription store records the key per subscription
 * and the sender prunes subscriptions that no longer match.
 * @module
 */

import fs from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys } from 'web-push';
import { ensurePushDir, getPushDir } from './paths.js';

export type VapidSource = 'env' | 'file';

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  source: VapidSource;
}

/** Raised when VAPID configuration is present but unusable. */
export class VapidConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VapidConfigError';
  }
}

/**
 * Default `sub` claim when `NERVE_VAPID_SUBJECT` is unset. Push services use
 * it only to contact the sender about abuse, and it must be an `https:` URL
 * or a `mailto:` address. Nerve never invents an email address, so it uses the
 * public HTTPS origin when one is configured and otherwise the project page.
 */
export const DEFAULT_VAPID_SUBJECT = 'https://github.com/daggerhashimoto/openclaw-nerve';

const SUBJECT_PATTERN = /^(mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https:\/\/[^\s/]+[^\s]*)$/;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodedLength(value: string): number {
  return Buffer.from(value, 'base64url').length;
}

/** An uncompressed P-256 point: 65 bytes, base64url without padding. */
export function isValidVapidPublicKey(value: string): boolean {
  return BASE64URL.test(value) && decodedLength(value) === 65;
}

/** A P-256 private scalar: 32 bytes, base64url without padding. */
export function isValidVapidPrivateKey(value: string): boolean {
  return BASE64URL.test(value) && decodedLength(value) === 32;
}

export function isValidVapidSubject(value: string): boolean {
  return SUBJECT_PATTERN.test(value);
}

function defaultSubject(env: NodeJS.ProcessEnv): string {
  const origin = env.NERVE_PUBLIC_ORIGIN?.trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'https:') return parsed.origin;
    } catch {
      // fall through to the project URL
    }
  }
  return DEFAULT_VAPID_SUBJECT;
}

function readEnvConfig(env: NodeJS.ProcessEnv): VapidConfig | null {
  const publicKey = env.NERVE_VAPID_PUBLIC_KEY?.trim() ?? '';
  const privateKey = env.NERVE_VAPID_PRIVATE_KEY?.trim() ?? '';
  const subject = env.NERVE_VAPID_SUBJECT?.trim() || defaultSubject(env);

  if (!publicKey && !privateKey) {
    if (env.NERVE_VAPID_SUBJECT?.trim() && !isValidVapidSubject(env.NERVE_VAPID_SUBJECT.trim())) {
      throw new VapidConfigError(
        'NERVE_VAPID_SUBJECT must be an https: URL or a mailto: address.',
      );
    }
    return null;
  }

  if (!publicKey || !privateKey) {
    throw new VapidConfigError(
      'NERVE_VAPID_PUBLIC_KEY and NERVE_VAPID_PRIVATE_KEY must be set together.',
    );
  }
  if (!isValidVapidPublicKey(publicKey)) {
    throw new VapidConfigError(
      'NERVE_VAPID_PUBLIC_KEY is not a base64url-encoded 65-byte P-256 public key.',
    );
  }
  if (!isValidVapidPrivateKey(privateKey)) {
    throw new VapidConfigError(
      'NERVE_VAPID_PRIVATE_KEY is not a base64url-encoded 32-byte P-256 private key.',
    );
  }
  if (!isValidVapidSubject(subject)) {
    throw new VapidConfigError('NERVE_VAPID_SUBJECT must be an https: URL or a mailto: address.');
  }

  return { publicKey, privateKey, subject, source: 'env' };
}

interface VapidFile {
  publicKey: string;
  privateKey: string;
  createdAt: number;
}

function parseVapidFile(filePath: string, raw: string): VapidFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VapidConfigError(
      `${filePath} is not valid JSON. Fix or remove it (removing it invalidates existing push subscriptions).`,
    );
  }
  const record = parsed as Partial<VapidFile> | null;
  if (
    !record ||
    typeof record.publicKey !== 'string' ||
    typeof record.privateKey !== 'string' ||
    !isValidVapidPublicKey(record.publicKey) ||
    !isValidVapidPrivateKey(record.privateKey)
  ) {
    throw new VapidConfigError(
      `${filePath} does not contain a valid VAPID keypair. Fix or remove it (removing it invalidates existing push subscriptions).`,
    );
  }
  return {
    publicKey: record.publicKey,
    privateKey: record.privateKey,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
  };
}

/** How long a creation lock may sit before it is treated as left by a crashed process. */
const CREATE_LOCK_STALE_MS = 10_000;
const CREATE_LOCK_WAIT_MS = 5_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Publish `tmp` as `filePath` on a filesystem without hard links. Exactly one
 * process wins: a lock directory (`mkdir` is atomic everywhere) serialises the
 * creators, and the winner `rename`s the complete temp file into place, so a
 * reader never sees a partial file and an existing key is never replaced.
 */
function publishWithLock(tmp: string, filePath: string): void {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + CREATE_LOCK_WAIT_MS;

  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    // Another process is creating the key; its result is ours to use.
    if (fs.existsSync(filePath)) return;
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > CREATE_LOCK_STALE_MS) {
        fs.rmdirSync(lockPath);
        continue;
      }
    } catch {
      continue; // the lock vanished between the checks; try to take it again
    }
    if (Date.now() > deadline) {
      throw new VapidConfigError(`Timed out waiting for ${lockPath}. Remove it if no other Nerve process is starting.`);
    }
    sleepSync(25);
  }

  try {
    if (!fs.existsSync(filePath)) fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
}

/**
 * Create `vapid.json` only if it does not exist yet. The keypair is written to
 * a temp file and hard-linked into place, so two processes racing on first use
 * cannot both win and a reader never sees a half-written file. Filesystems
 * without hard links publish the same complete temp file under a creation lock
 * (see {@link publishWithLock}).
 */
function createVapidFileIfAbsent(filePath: string): void {
  ensurePushDir(path.dirname(filePath));
  const keys = generateVAPIDKeys();
  const contents = `${JSON.stringify({ ...keys, createdAt: Date.now() }, null, 2)}\n`;
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;

  fs.writeFileSync(tmp, contents, { mode: 0o600 });
  try {
    try {
      fs.linkSync(tmp, filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') throw err;
      publishWithLock(tmp, filePath);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readOrCreateFileConfig(env: NodeJS.ProcessEnv, dir: string): VapidConfig {
  const filePath = path.join(dir, 'vapid.json');

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    createVapidFileIfAbsent(filePath);
    raw = fs.readFileSync(filePath, 'utf8');
  }

  const file = parseVapidFile(filePath, raw);
  return {
    publicKey: file.publicKey,
    privateKey: file.privateKey,
    // readEnvConfig has already validated an explicit subject when no keys are set.
    subject: env.NERVE_VAPID_SUBJECT?.trim() || defaultSubject(env),
    source: 'file',
  };
}

let cached: { key: string; config: VapidConfig } | null = null;

function cacheKey(env: NodeJS.ProcessEnv, dir: string): string {
  return [
    dir,
    env.NERVE_VAPID_PUBLIC_KEY ?? '',
    env.NERVE_VAPID_PRIVATE_KEY ?? '',
    env.NERVE_VAPID_SUBJECT ?? '',
    env.NERVE_PUBLIC_ORIGIN ?? '',
  ].join('\0');
}

/**
 * Resolve the VAPID configuration, generating and persisting a keypair on
 * first use. Cached per (data dir, env) so the file is read once per process.
 *
 * @throws {VapidConfigError} when env or file configuration is invalid.
 */
export function getVapidConfig(env: NodeJS.ProcessEnv = process.env): VapidConfig {
  const dir = getPushDir();
  const key = cacheKey(env, dir);
  if (cached?.key === key) return cached.config;

  const config = readEnvConfig(env) ?? readOrCreateFileConfig(env, dir);
  cached = { key, config };
  return config;
}

/** Test hook: drop the cached configuration. */
export function resetVapidConfigCache(): void {
  cached = null;
}
