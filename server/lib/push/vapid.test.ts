/** Tests for VAPID key resolution, persistence and validation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateVAPIDKeys } from 'web-push';
import {
  DEFAULT_VAPID_SUBJECT,
  VapidConfigError,
  getVapidConfig,
  isValidVapidPrivateKey,
  isValidVapidPublicKey,
  isValidVapidSubject,
  resetVapidConfigCache,
} from './vapid.js';

let dataDir: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-vapid-'));
  previousDataDir = process.env.NERVE_DATA_DIR;
  process.env.NERVE_DATA_DIR = dataDir;
  resetVapidConfigCache();
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.NERVE_DATA_DIR;
  else process.env.NERVE_DATA_DIR = previousDataDir;
  resetVapidConfigCache();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const vapidFile = () => path.join(dataDir, 'push', 'vapid.json');

describe('generated keypair', () => {
  it('is generated on first use and persisted privately', () => {
    expect(fs.existsSync(vapidFile())).toBe(false);

    const config = getVapidConfig({});

    expect(config.source).toBe('file');
    expect(isValidVapidPublicKey(config.publicKey)).toBe(true);
    expect(isValidVapidPrivateKey(config.privateKey)).toBe(true);
    expect(fs.existsSync(vapidFile())).toBe(true);
    expect(fs.statSync(vapidFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dataDir, 'push')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(vapidFile(), 'utf8'))).toMatchObject({
      publicKey: config.publicKey,
      privateKey: config.privateKey,
    });
  });

  it('reuses the persisted keypair across processes (cache cleared)', () => {
    const first = getVapidConfig({});
    resetVapidConfigCache();
    const second = getVapidConfig({});

    expect(second.publicKey).toBe(first.publicKey);
    expect(second.privateKey).toBe(first.privateKey);
  });

  it('never overwrites an existing keypair when a second writer races on first use', () => {
    const existing = generateVAPIDKeys();
    fs.mkdirSync(path.join(dataDir, 'push'), { recursive: true });
    fs.writeFileSync(vapidFile(), JSON.stringify({ ...existing, createdAt: 1 }), { mode: 0o600 });

    expect(getVapidConfig({}).publicKey).toBe(existing.publicKey);
  });

  it('refuses to replace a corrupt file, because that would orphan every subscription', () => {
    fs.mkdirSync(path.join(dataDir, 'push'), { recursive: true });
    fs.writeFileSync(vapidFile(), '{not json');

    expect(() => getVapidConfig({})).toThrow(VapidConfigError);
    expect(fs.readFileSync(vapidFile(), 'utf8')).toBe('{not json');
  });

  it('rejects a file with a malformed key', () => {
    fs.mkdirSync(path.join(dataDir, 'push'), { recursive: true });
    fs.writeFileSync(vapidFile(), JSON.stringify({ publicKey: 'short', privateKey: 'short' }));

    expect(() => getVapidConfig({})).toThrow(/valid VAPID keypair/);
  });
});

describe('generated keypair without hard links', () => {
  const noHardLinks = () =>
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('publishes the complete file and leaves no temp or lock files behind', () => {
    noHardLinks();

    const config = getVapidConfig({});

    expect(JSON.parse(fs.readFileSync(vapidFile(), 'utf8'))).toMatchObject({ publicKey: config.publicKey });
    expect(fs.statSync(vapidFile()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(dataDir, 'push'))).toEqual(['vapid.json']);
  });

  it('never writes the final path in place, so a reader cannot see partial JSON', () => {
    noHardLinks();
    const writes: string[] = [];
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      writes.push(String(target));
      return (realWrite as (...args: unknown[]) => void)(target, ...rest);
    }) as typeof fs.writeFileSync);

    getVapidConfig({});

    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((target) => target !== vapidFile())).toBe(true);
  });

  it('keeps a keypair another process published first', () => {
    const winner = generateVAPIDKeys();
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      // The racing process wins between our read and our publish.
      fs.writeFileSync(vapidFile(), JSON.stringify({ ...winner, createdAt: 1 }), { mode: 0o600 });
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });

    expect(getVapidConfig({}).publicKey).toBe(winner.publicKey);
    expect(fs.readdirSync(path.join(dataDir, 'push'))).toEqual(['vapid.json']);
  });

  it('takes over a creation lock left by a crashed process', () => {
    noHardLinks();
    fs.mkdirSync(path.join(dataDir, 'push'), { recursive: true });
    const lock = `${vapidFile()}.lock`;
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);

    const config = getVapidConfig({});

    expect(JSON.parse(fs.readFileSync(vapidFile(), 'utf8')).publicKey).toBe(config.publicKey);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('environment keys', () => {
  it('takes keys from the environment and writes nothing to disk', () => {
    const keys = generateVAPIDKeys();

    const config = getVapidConfig({
      NERVE_VAPID_PUBLIC_KEY: keys.publicKey,
      NERVE_VAPID_PRIVATE_KEY: keys.privateKey,
      NERVE_VAPID_SUBJECT: 'mailto:ops@example.com',
    });

    expect(config).toEqual({
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: 'mailto:ops@example.com',
      source: 'env',
    });
    expect(fs.existsSync(vapidFile())).toBe(false);
  });

  it('requires both keys', () => {
    const keys = generateVAPIDKeys();
    expect(() => getVapidConfig({ NERVE_VAPID_PUBLIC_KEY: keys.publicKey })).toThrow(/set together/);
    expect(() => getVapidConfig({ NERVE_VAPID_PRIVATE_KEY: keys.privateKey })).toThrow(/set together/);
  });

  it('rejects malformed keys and subjects instead of falling back to a generated key', () => {
    const keys = generateVAPIDKeys();
    expect(() =>
      getVapidConfig({ NERVE_VAPID_PUBLIC_KEY: 'nope', NERVE_VAPID_PRIVATE_KEY: keys.privateKey }),
    ).toThrow(/public key/);
    expect(() =>
      getVapidConfig({ NERVE_VAPID_PUBLIC_KEY: keys.publicKey, NERVE_VAPID_PRIVATE_KEY: 'nope' }),
    ).toThrow(/private key/);
    expect(() =>
      getVapidConfig({
        NERVE_VAPID_PUBLIC_KEY: keys.publicKey,
        NERVE_VAPID_PRIVATE_KEY: keys.privateKey,
        NERVE_VAPID_SUBJECT: 'ops@example.com',
      }),
    ).toThrow(/NERVE_VAPID_SUBJECT/);
    expect(fs.existsSync(vapidFile())).toBe(false);
  });
});

describe('subject', () => {
  it('defaults to the project URL, never an invented email', () => {
    expect(getVapidConfig({}).subject).toBe(DEFAULT_VAPID_SUBJECT);
  });

  it('uses an https public origin when one is configured', () => {
    expect(getVapidConfig({ NERVE_PUBLIC_ORIGIN: 'https://nerve.example.com:3443/' }).subject).toBe(
      'https://nerve.example.com:3443',
    );
  });

  it('ignores a non-https public origin', () => {
    expect(getVapidConfig({ NERVE_PUBLIC_ORIGIN: 'http://nerve.local' }).subject).toBe(DEFAULT_VAPID_SUBJECT);
  });

  it('applies an explicit subject to the generated keypair too', () => {
    expect(getVapidConfig({ NERVE_VAPID_SUBJECT: 'mailto:ops@example.com' }).subject).toBe('mailto:ops@example.com');

    // And to a keypair that already exists on disk.
    resetVapidConfigCache();
    const again = getVapidConfig({ NERVE_VAPID_SUBJECT: 'https://ops.example.com' });
    expect(again.source).toBe('file');
    expect(again.subject).toBe('https://ops.example.com');
  });

  it('prefers an explicit subject over the public origin', () => {
    const config = getVapidConfig({
      NERVE_VAPID_SUBJECT: 'mailto:ops@example.com',
      NERVE_PUBLIC_ORIGIN: 'https://nerve.example.com',
    });
    expect(config.subject).toBe('mailto:ops@example.com');
  });

  it('accepts only https: and mailto: subjects', () => {
    expect(isValidVapidSubject('mailto:a@b.co')).toBe(true);
    expect(isValidVapidSubject('https://nerve.example.com')).toBe(true);
    expect(isValidVapidSubject('http://nerve.example.com')).toBe(false);
    expect(isValidVapidSubject('a@b.co')).toBe(false);
  });
});
