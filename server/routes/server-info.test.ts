/** Tests for the GET /api/server-info endpoint. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';

let execFileImpl: (...args: unknown[]) => void;
let readFileImpl: (...args: unknown[]) => Promise<string>;

const runtime = vi.hoisted(() => ({
  platform: 'linux' as NodeJS.Platform,
  /** What the port-based gateway lookup answers; null means it finds nothing and the name lookups run. */
  listeningPid: null as number | null,
}));

vi.mock('../lib/gateway-locator.js', () => ({
  gatewayLocator: { find: async () => runtime.listeningPid },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mock = { ...actual, platform: () => runtime.platform };
  return { ...mock, default: mock };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const mock = { ...actual, execFile: (...args: unknown[]) => execFileImpl(...args) };
  return { ...mock, default: mock };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mock = {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: (...args: unknown[]) => readFileImpl(...args),
    },
  };
  return { ...mock, default: mock };
});

vi.mock('../lib/config.js', () => ({
  config: { agentName: 'Jen' },
}));

vi.mock('../lib/openclaw-config.js', () => ({
  getDefaultAgentWorkspaceRoot: () => '/mock/workspaces',
}));

vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitGeneral: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}));

async function buildApp(platform: NodeJS.Platform) {
  runtime.platform = platform;
  vi.resetModules();
  const mod = await import('./server-info.js');
  const app = new Hono();
  app.route('/', mod.default);
  return app;
}

afterEach(() => {
  runtime.listeningPid = null;
  vi.clearAllMocks();
  vi.resetModules();
});

describe('GET /api/server-info', () => {
  it('returns Linux gateway start time from /proc', async () => {
    execFileImpl = (file, args, _opts, cb) => {
      expect(file).toBe('pgrep');
      expect(args).toEqual(['-f', 'openclaw-gatewa']);
      (cb as (err: Error | null, stdout: string) => void)(null, '72246\n');
    };

    readFileImpl = async (filePath) => {
      if (filePath === '/proc/72246/stat') {
        const afterCommFields = [
          'S', '1', '2', '3', '4', '5', '6', '7', '8', '9',
          '10', '11', '12', '13', '14', '15', '16', '17', '18', '1234',
        ];
        return `72246 (openclaw-gateway) ${afterCommFields.join(' ')}`;
      }
      if (filePath === '/proc/stat') {
        return 'cpu 1 2 3 4\nbtime 1700000000\n';
      }
      throw new Error(`Unexpected read: ${String(filePath)}`);
    };

    const app = await buildApp('linux');
    const res = await app.request('/api/server-info');
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.gatewayStartedAt).toBe(1700000012340);
    expect(typeof json.serverTime).toBe('number');
    expect(json.agentName).toBe('Jen');
    expect(json.defaultAgentWorkspaceRoot).toBe('/mock/workspaces');
  });

  it('returns macOS gateway start time from ps output', async () => {
    const execCalls: Array<{ file: unknown; args: unknown }> = [];

    execFileImpl = (file, args, _opts, cb) => {
      execCalls.push({ file, args });
      if (file === 'ps' && Array.isArray(args) && args[0] === '-axo') {
        (cb as (err: Error | null, stdout: string) => void)(null, '72245 openclaw\n72246 openclaw-gateway\n');
        return;
      }
      if (file === 'ps' && Array.isArray(args) && args[0] === '-p') {
        (cb as (err: Error | null, stdout: string) => void)(null, 'Tue Mar 31 20:14:31 2026\n');
        return;
      }
      throw new Error(`Unexpected exec: ${String(file)}`);
    };

    readFileImpl = async () => {
      throw new Error('macOS path should not read /proc');
    };

    const app = await buildApp('darwin');
    const res = await app.request('/api/server-info');
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.gatewayStartedAt).toBe(new Date('Tue Mar 31 20:14:31 2026').getTime());
    expect(json.defaultAgentWorkspaceRoot).toBe('/mock/workspaces');
    expect(execCalls).toEqual([
      { file: 'ps', args: ['-axo', 'pid=,comm='] },
      { file: 'ps', args: ['-p', '72246', '-o', 'lstart='] },
    ]);
  });

  it('takes the gateway from the port it listens on, so a MainThread process name is no obstacle', async () => {
    runtime.listeningPid = 1745659;
    execFileImpl = () => {
      throw new Error('no pgrep or ps when the listening process is known');
    };
    readFileImpl = async (filePath) => {
      if (filePath === '/proc/1745659/stat') {
        const afterCommFields = [
          'S', '1', '2', '3', '4', '5', '6', '7', '8', '9',
          '10', '11', '12', '13', '14', '15', '16', '17', '18', '1234',
        ];
        return `1745659 (MainThread) ${afterCommFields.join(' ')}`;
      }
      if (filePath === '/proc/stat') return 'cpu 1 2 3 4\nbtime 1700000000\n';
      throw new Error(`Unexpected read: ${String(filePath)}`);
    };

    const app = await buildApp('linux');
    const json = (await (await app.request('/api/server-info')).json()) as Record<string, unknown>;
    expect(json.gatewayStartedAt).toBe(Math.round((1700000000 + 12.34) * 1000));
  });

  it('forces C locale on subprocess calls so non-English macOS dates stay parseable', async () => {
    const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];

    execFileImpl = (file, args, opts, cb) => {
      seenEnvs.push((opts as { env?: Record<string, string | undefined> })?.env);
      if (file === 'ps' && Array.isArray(args) && args[0] === '-axo') {
        (cb as (err: Error | null, stdout: string) => void)(null, '72246 openclaw-gateway\n');
        return;
      }
      if (file === 'ps' && Array.isArray(args) && args[0] === '-p') {
        (cb as (err: Error | null, stdout: string) => void)(null, 'Tue Mar 31 20:14:31 2026\n');
        return;
      }
      throw new Error(`Unexpected exec: ${String(file)}`);
    };

    const app = await buildApp('darwin');
    const res = await app.request('/api/server-info');
    expect(res.status).toBe(200);
    expect(seenEnvs).toHaveLength(2);
    for (const env of seenEnvs) {
      expect(env?.LC_ALL).toBe('C');
      expect(env?.LANG).toBe('C');
    }
  });

  it('negative-caches null gateway lookups for 30s to avoid spawning ps on every request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));

    let execCount = 0;
    execFileImpl = (_file, _args, _opts, cb) => {
      execCount++;
      (cb as (err: Error | null, stdout: string) => void)(null, '100 node\n');
    };

    try {
      const app = await buildApp('darwin');
      const first = (await (await app.request('/api/server-info')).json()) as Record<string, unknown>;
      expect(first.gatewayStartedAt).toBeNull();
      expect(execCount).toBe(1);

      vi.setSystemTime(new Date('2026-12-20T10:00:15Z'));
      const second = (await (await app.request('/api/server-info')).json()) as Record<string, unknown>;
      expect(second.gatewayStartedAt).toBeNull();
      expect(execCount).toBe(1);

      vi.setSystemTime(new Date('2026-12-20T10:00:31Z'));
      const third = (await (await app.request('/api/server-info')).json()) as Record<string, unknown>;
      expect(third.gatewayStartedAt).toBeNull();
      expect(execCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns null instead of NaN when Linux /proc stat fields are malformed', async () => {
    runtime.listeningPid = 9999;
    execFileImpl = () => {
      throw new Error('no pgrep or ps expected');
    };
    readFileImpl = async (filePath) => {
      if (filePath === '/proc/9999/stat') {
        return '9999 (openclaw-gateway) S 1 2';
      }
      if (filePath === '/proc/stat') {
        return 'btime not-a-number\n';
      }
      throw new Error(`Unexpected read: ${String(filePath)}`);
    };

    const app = await buildApp('linux');
    const json = (await (await app.request('/api/server-info')).json()) as Record<string, unknown>;
    expect(json.gatewayStartedAt).toBeNull();
  });
});
