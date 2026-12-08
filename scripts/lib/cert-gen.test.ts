/* @vitest-environment node */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: mocks.execFileSync,
}));

const { generateSelfSignedCert } = await import('./cert-gen.js');

describe('generateSelfSignedCert', () => {
  let root = '';

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(path.join(os.tmpdir(), 'nerve-cert-gen-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('invokes openssl via execFileSync with an argv array so special characters in paths are never shell-expanded', () => {
    const projectRoot = path.join(root, 'my "nerve" $(echo pwn)');
    mkdirSync(projectRoot, { recursive: true });

    const result = generateSelfSignedCert(projectRoot);

    expect(result.ok).toBe(true);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = mocks.execFileSync.mock.calls[0];
    expect(bin).toBe('openssl');
    expect(args).toEqual([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      path.join(projectRoot, 'certs', 'key.pem'),
      '-out',
      path.join(projectRoot, 'certs', 'cert.pem'),
      '-days',
      '365',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ]);
    expect(opts).toEqual({ stdio: 'pipe', timeout: 15_000 });
    expect(existsSync(path.join(projectRoot, 'certs'))).toBe(true);
  });

  it('skips openssl when certs/cert.pem and certs/key.pem already exist', () => {
    const certsDir = path.join(root, 'certs');
    mkdirSync(certsDir, { recursive: true });
    writeFileSync(path.join(certsDir, 'cert.pem'), 'cert');
    writeFileSync(path.join(certsDir, 'key.pem'), 'key');

    const result = generateSelfSignedCert(root);

    expect(result).toEqual({ ok: true, message: 'Certificates already exist at certs/' });
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it('returns ok: false with error details when openssl fails', () => {
    mocks.execFileSync.mockImplementationOnce(() => {
      throw new Error('openssl not found');
    });

    const result = generateSelfSignedCert(root);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('openssl not found');
  });
});
