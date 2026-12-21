import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type MockResponse = { status: number; body: string };

const { httpGetMock } = vi.hoisted(() => ({
  httpGetMock: vi.fn(),
}));

vi.mock('node:http', () => ({
  default: {
    get: httpGetMock,
  },
  get: httpGetMock,
}));

function createMockRequest() {
  return {
    on: vi.fn().mockReturnThis(),
    destroy: vi.fn(),
  };
}

function createMockResponse({ status, body }: MockResponse) {
  const response = new EventEmitter() as EventEmitter & { statusCode?: number };
  response.statusCode = status;

  queueMicrotask(() => {
    if (body.length > 0) {
      response.emit('data', Buffer.from(body));
    }
    response.emit('end');
  });

  return response;
}

describe('updater health checks', () => {
  const originalEnv = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.resetModules();
    httpGetMock.mockReset();
    process.env = { ...originalEnv };
    delete process.env.HOST;
    delete process.env.PORT;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function createProjectEnv(lines: string[], pkgName = 'openclaw-nerve') {
    const dir = mkdtempSync(join(tmpdir(), 'updater-health-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, '.env'), `${lines.join('\n')}\n`, 'utf-8');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.2.3' }), 'utf-8');
    return dir;
  }

  function mockHealthyVersion(version: string, name = 'openclaw-nerve') {
    const responses: MockResponse[] = [
      { status: 200, body: JSON.stringify({ status: 'ok', uptime: 1 }) },
      { status: 200, body: JSON.stringify({ name, version }) },
    ];

    httpGetMock.mockImplementation((url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
      const next = responses.shift();
      if (!next) throw new Error(`Unexpected request: ${url}`);
      queueMicrotask(() => callback(createMockResponse(next)));
      return createMockRequest();
    });
  }

  it('uses the configured loopback host for health probes', async () => {
    const cwd = createProjectEnv(['HOST=127.0.0.1', 'PORT=4310']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4310/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('falls back to loopback when the server binds to 0.0.0.0', async () => {
    const cwd = createProjectEnv(['HOST=0.0.0.0', 'PORT=4311']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4311/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('strips quotes from the configured port before probing health', async () => {
    const cwd = createProjectEnv(['HOST=127.0.0.1', 'PORT="4311"']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4311/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('strips quotes from the configured host before probing health', async () => {
    const cwd = createProjectEnv(['HOST="0.0.0.0"', 'PORT=4311']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4311/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('probes IPv6 unspecified bind through loopback', async () => {
    const cwd = createProjectEnv(['HOST=::', 'PORT=4312']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://[::1]:4312/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('probes bracketed IPv6 unspecified bind through loopback', async () => {
    const cwd = createProjectEnv(['HOST=[::]', 'PORT=4313']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://[::1]:4313/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('uses a specific configured LAN or tailnet host for health probes', async () => {
    const cwd = createProjectEnv(['HOST=100.92.14.6', 'PORT=4314']);
    mockHealthyVersion('1.2.3');

    const { checkHealth } = await import('./health.js');
    const result = await checkHealth(cwd, '1.2.3');

    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://100.92.14.6:4314/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('ignores shell HOST and PORT overrides in favor of .env values', async () => {
    process.env.HOST = '192.0.2.99';
    process.env.PORT = '9999';
    const cwd = createProjectEnv(['HOST=127.0.0.1', 'PORT=4315']);
    mockHealthyVersion('1.2.3');

    const { checkHealth, resolveHealthCheckBaseUrl } = await import('./health.js');
    expect(resolveHealthCheckBaseUrl(cwd)).toBe('http://127.0.0.1:4315');

    const result = await checkHealth(cwd, '1.2.3');
    expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
    expect(httpGetMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4315/health',
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('ignores empty shell HOST and PORT and falls back to defaults for out-of-range ports', async () => {
    process.env.HOST = '';
    process.env.PORT = '';
    const cwdZero = createProjectEnv(['HOST=127.0.0.1', 'PORT=0']);
    const cwdHigh = createProjectEnv(['HOST=127.0.0.1', 'PORT=70000']);
    const cwdTrailing = createProjectEnv(['HOST=127.0.0.1', 'PORT=4315abc']);

    const { resolveHealthCheckBaseUrl } = await import('./health.js');
    expect(resolveHealthCheckBaseUrl(cwdZero)).toBe('http://127.0.0.1:3080');
    expect(resolveHealthCheckBaseUrl(cwdHigh)).toBe('http://127.0.0.1:3080');
    expect(resolveHealthCheckBaseUrl(cwdTrailing)).toBe('http://127.0.0.1:3080');
  });

  it('rejects non-ok health status and mismatched package name until valid responses arrive', async () => {
    const cwd = createProjectEnv(['HOST=127.0.0.1', 'PORT=4316']);
    const responses: MockResponse[] = [
      { status: 200, body: JSON.stringify({ status: 'degraded' }) },
      { status: 200, body: JSON.stringify({ status: 'ok' }) },
      { status: 200, body: JSON.stringify({ name: 'some-other-service', version: '1.2.3' }) },
      { status: 200, body: JSON.stringify({ status: 'ok' }) },
      { status: 200, body: JSON.stringify({ name: 'openclaw-nerve', version: '1.2.3' }) },
    ];
    httpGetMock.mockImplementation((url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
      const next = responses.shift();
      if (!next) throw new Error(`Unexpected request: ${url}`);
      queueMicrotask(() => callback(createMockResponse(next)));
      return createMockRequest();
    });

    vi.useFakeTimers();
    try {
      const { checkHealth } = await import('./health.js');
      const promise = checkHealth(cwd, '1.2.3');
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;
      expect(result).toMatchObject({ healthy: true, versionMatch: true, reportedVersion: '1.2.3' });
      expect(httpGetMock).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
