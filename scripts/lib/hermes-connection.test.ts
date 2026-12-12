import { input, password } from '@inquirer/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectHermesConnection, validateSidecarToken, validateSidecarUrl } from './hermes-connection.js';

vi.mock('@inquirer/prompts', () => ({ input: vi.fn(), password: vi.fn() }));
vi.mock('./banner.js', () => ({ dim: vi.fn(), warn: vi.fn(), promptTheme: {} }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('Hermes setup', () => {
  it('asks for a distinct token, never offering an OpenClaw credential or the Hermes key', async () => {
    vi.stubEnv('OPENCLAW_GATEWAY_TOKEN', 'existing-openclaw-token');
    vi.stubEnv('HERMES_API_KEY', 'private-hermes-api-key');
    vi.mocked(input).mockResolvedValueOnce('http://127.0.0.1:18800/');
    vi.mocked(password).mockResolvedValueOnce('test-sidecar-token');
    expect(await collectHermesConnection()).toEqual({
      GATEWAY_URL: 'http://127.0.0.1:18800',
      GATEWAY_TOKEN: 'test-sidecar-token',
    });
    expect(input).toHaveBeenCalledWith(expect.objectContaining({ default: 'http://127.0.0.1:18791' }));
    expect(vi.mocked(password).mock.calls[0][0]).not.toHaveProperty('default');
    expect(validateSidecarToken('private-hermes-api-key')).not.toBe(true);
  });

  it('accepts loopback or TLS, but not credentials or non-origin addresses', () => {
    for (const url of ['http://127.0.0.1:18791', 'http://[::1]:18791', 'https://proxy.example/']) {
      expect(validateSidecarUrl(url)).toBe(true);
    }
    for (const url of ['localhost', 'ws://localhost', 'http://remote.example', 'https://user:key@host', 'http://localhost/foo', 'https://host?key=x', 'https://host#part']) {
      expect(validateSidecarUrl(url)).not.toBe(true);
    }
  });

  it('rejects short tokens and tokens that may change in transit or in .env', () => {
    expect(validateSidecarToken('a'.repeat(16))).toBe(true);
    for (const token of ['a'.repeat(15), 'a'.repeat(4097), 'not-a-token#comment', '"wrapped-in-quotes"', 'whitespace inside', 'newline\nGATEWAY_TOKEN=oops']) {
      expect(validateSidecarToken(token)).not.toBe(true);
    }
  });
});
