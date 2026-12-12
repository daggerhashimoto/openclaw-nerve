import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, isLoopbackHost, parseConfig } from '../../src/config.js';

const KEY = 'hermes-key-abcdefghijklmnop';
const TOKEN = 'sidecar-token-0123456789';
const base = { HERMES_API_KEY: KEY, HERMES_SIDECAR_TOKEN: TOKEN };

function problems(env: Record<string, string | undefined>): string[] {
  try {
    parseConfig(env, { homedir: '/users/someone' });
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems;
  }
  return [];
}

describe('parseConfig', () => {
  it('fills the plan\'s defaults', () => {
    const config = parseConfig(base, { homedir: '/users/someone' });
    expect(config).toMatchObject({
      hermesApiKey: KEY,
      token: TOKEN,
      host: '127.0.0.1',
      port: 18791,
      agentId: 'hermes',
      stateDir: path.resolve('/users/someone/.nerve/hermes-sidecar'),
      logLevel: 'info',
      frameLog: null,
      hermesTimeoutMs: 15_000,
    });
    expect(config.hermesUrl.toString()).toBe('http://127.0.0.1:8642/');
  });

  it('takes every variable', () => {
    const config = parseConfig({
      ...base,
      HERMES_URL: 'https://hermes.example/p/work',
      HERMES_SIDECAR_HOST: 'localhost',
      HERMES_SIDECAR_PORT: '18991',
      HERMES_SIDECAR_STATE_DIR: '~/state',
      HERMES_SIDECAR_AGENT_ID: 'nous-1',
      HERMES_SIDECAR_LOG_LEVEL: 'DEBUG',
      HERMES_SIDECAR_FRAME_LOG: '~/frames.jsonl',
      HERMES_SIDECAR_HERMES_TIMEOUT_MS: '2000',
    }, { homedir: '/users/someone' });
    expect(config).toMatchObject({
      host: 'localhost', port: 18991, agentId: 'nous-1', logLevel: 'debug', hermesTimeoutMs: 2000,
      stateDir: path.resolve('/users/someone/state'), frameLog: path.resolve('/users/someone/frames.jsonl'),
    });
    expect(config.hermesUrl.pathname).toBe('/p/work');
  });

  it.each(['state', './state', '../state', '~other/state'])('rejects a cwd-dependent state path: %s', (dir) => {
    expect(problems({ ...base, HERMES_SIDECAR_STATE_DIR: dir })).toEqual([
      expect.stringMatching(/^HERMES_SIDECAR_STATE_DIR .*absolute/),
    ]);
  });

  it('keeps the existing absolute state location, including after home expansion', () => {
    const homedir = path.resolve('/users/someone');
    const dir = path.join(homedir, 'saved-state');
    for (const value of [dir, '~/saved-state']) {
      expect(parseConfig({ ...base, HERMES_SIDECAR_STATE_DIR: value }, { homedir }).stateDir).toBe(dir);
    }
  });

  it('requires the key and the token, and a token that is long and not the key', () => {
    expect(problems({})).toEqual([
      expect.stringMatching(/^HERMES_API_KEY is required/),
      expect.stringMatching(/^HERMES_SIDECAR_TOKEN is required/),
    ]);
    expect(problems({ HERMES_API_KEY: KEY, HERMES_SIDECAR_TOKEN: 'short' })).toEqual([expect.stringMatching(/at least 16/)]);
    expect(problems({ HERMES_API_KEY: KEY, HERMES_SIDECAR_TOKEN: KEY })).toEqual([expect.stringMatching(/must differ/)]);
  });

  it('refuses a non-loopback bind and cleartext Hermes on the network unless told', () => {
    expect(problems({ ...base, HERMES_SIDECAR_HOST: '0.0.0.0' })).toEqual([expect.stringMatching(/HERMES_SIDECAR_ALLOW_NON_LOOPBACK/)]);
    expect(problems({ ...base, HERMES_SIDECAR_HOST: '0.0.0.0', HERMES_SIDECAR_ALLOW_NON_LOOPBACK: '1' })).toEqual([]);
    expect(problems({ ...base, HERMES_URL: 'http://10.0.0.5:8642' })).toEqual([expect.stringMatching(/clear text/)]);
    expect(problems({ ...base, HERMES_URL: 'http://10.0.0.5:8642', HERMES_SIDECAR_ALLOW_INSECURE_HERMES: 'true' })).toEqual([]);
    expect(problems({ ...base, HERMES_URL: 'https://user:pw@h.example' })).toEqual([expect.stringMatching(/credentials/)]);
    expect(problems({ ...base, HERMES_URL: 'ftp://h.example' })).toEqual([expect.stringMatching(/http/)]);
    expect(problems({ ...base, HERMES_URL: 'not a url' })).toEqual([expect.stringMatching(/not a valid URL/)]);
  });

  it('checks ports, agent ids, log levels and timeouts', () => {
    expect(problems({ ...base, HERMES_SIDECAR_PORT: '70000' })).toHaveLength(1);
    expect(problems({ ...base, HERMES_SIDECAR_PORT: '12ab' })).toHaveLength(1);
    expect(problems({ ...base, HERMES_SIDECAR_AGENT_ID: 'Has Spaces' })).toHaveLength(1);
    expect(problems({ ...base, HERMES_SIDECAR_LOG_LEVEL: 'loud' })).toHaveLength(1);
    expect(problems({ ...base, HERMES_SIDECAR_HERMES_TIMEOUT_MS: '5' })).toHaveLength(1);
  });

  it('never echoes a secret in its errors', () => {
    const secretKey = 'super-secret-key-value-xyz';
    let thrown: unknown = null;
    try {
      parseConfig({ HERMES_API_KEY: secretKey, HERMES_SIDECAR_TOKEN: secretKey, HERMES_URL: `http://${secretKey}.example:1` });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).not.toContain(secretKey);
  });

  it('refuses a token longer than a client may send it, so startup cannot succeed with one no connect matches', () => {
    expect(problems({ HERMES_API_KEY: KEY, HERMES_SIDECAR_TOKEN: 't'.repeat(4097) })).toEqual([expect.stringMatching(/at most 4096/)]);
    expect(problems({ HERMES_API_KEY: KEY, HERMES_SIDECAR_TOKEN: 't'.repeat(4096) })).toEqual([]);
  });

  it('takes a bracketed IPv6 bind address and stores it bare', () => {
    expect(parseConfig({ ...base, HERMES_SIDECAR_HOST: '[::1]' }).host).toBe('::1');
  });
});

describe('isLoopbackHost', () => {
  it('knows loopback names and addresses', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ['0.0.0.0', '10.0.0.1', 'example.com', '::', '128.0.0.1']) expect(isLoopbackHost(host)).toBe(false);
  });
});
