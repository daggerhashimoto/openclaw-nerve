import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createGatewayLocator, findListeningPidDarwin, findListeningPidLinux, gatewayPortFromUrl, isGatewayCandidate,
  parseListeningInodes, parseLsofPid, type GatewayLookupDeps,
} from './gateway-process.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'gateway');
const tcp = fs.readFileSync(path.join(fixtures, 'proc-net-tcp'), 'utf8');
const tcp6 = fs.readFileSync(path.join(fixtures, 'proc-net-tcp6'), 'utf8');

// 0x4A55 is 19029, the port the gateway listens on in these fixtures.
const GATEWAY_PORT = 0x4a55;

describe('gatewayPortFromUrl', () => {
  it('reads the port of a gateway on this machine', () => {
    expect(gatewayPortFromUrl('http://127.0.0.1:18789')).toBe(18789);
    expect(gatewayPortFromUrl('ws://localhost:18789/ws')).toBe(18789);
    expect(gatewayPortFromUrl('http://[::1]:4000')).toBe(4000);
    expect(gatewayPortFromUrl('https://127.0.0.2')).toBe(443);
    expect(gatewayPortFromUrl('http://localhost')).toBe(80);
  });

  it('finds nothing for a gateway on another host or an unusable URL', () => {
    expect(gatewayPortFromUrl('http://gateway.example.net:18789')).toBeNull();
    expect(gatewayPortFromUrl('ws://100.64.1.2:18789')).toBeNull();
    expect(gatewayPortFromUrl('not a url')).toBeNull();
    expect(gatewayPortFromUrl('')).toBeNull();
    expect(gatewayPortFromUrl(undefined)).toBeNull();
  });
});

describe('parseListeningInodes', () => {
  it('takes the listening sockets on the port, from IPv4 and IPv6 tables', () => {
    expect(parseListeningInodes(tcp, GATEWAY_PORT)).toEqual(['7001']);
    expect(parseListeningInodes(tcp6, GATEWAY_PORT)).toEqual(['7101']);
  });

  it('ignores connections to and from the port, and other ports', () => {
    // Inodes 7003 and 7004 are established connections on this port; 7002 listens elsewhere.
    expect(parseListeningInodes(tcp, GATEWAY_PORT)).not.toContain('7003');
    expect(parseListeningInodes(tcp, GATEWAY_PORT)).not.toContain('7004');
    expect(parseListeningInodes(tcp, 0x0bf8)).toEqual(['7002']);
    expect(parseListeningInodes(tcp, 9999)).toEqual([]);
    expect(parseListeningInodes('', GATEWAY_PORT)).toEqual([]);
  });
});

describe('parseLsofPid', () => {
  it('reads the first process of lsof -F output', () => {
    expect(parseLsofPid('p534\nf248\nf249\n')).toBe(534);
    expect(parseLsofPid('')).toBeNull();
  });
});

/** A Linux host: sockets by inode in /proc/net, open files by PID, and each process's name. */
function linuxDeps(options: {
  fds: Record<number, Record<string, string>>;
  comm: Record<number, string>;
  unreadable?: number[];
}) {
  const reads: string[] = [];
  const deps: GatewayLookupDeps = {
    readFile: async (p) => {
      reads.push(p);
      if (p === '/proc/net/tcp') return tcp;
      if (p === '/proc/net/tcp6') return tcp6;
      const comm = /^\/proc\/(\d+)\/comm$/.exec(p);
      if (comm && options.comm[Number(comm[1])] !== undefined) return `${options.comm[Number(comm[1])]}\n`;
      throw new Error(`ENOENT ${p}`);
    },
    readdir: async (p) => {
      reads.push(p);
      if (p === '/proc') return [...Object.keys(options.comm), 'self', 'net'];
      const fd = /^\/proc\/(\d+)\/fd$/.exec(p);
      if (fd && !options.unreadable?.includes(Number(fd[1])) && options.fds[Number(fd[1])]) return Object.keys(options.fds[Number(fd[1])]!);
      throw new Error(`EACCES ${p}`);
    },
    readlink: async (p) => {
      reads.push(p);
      const m = /^\/proc\/(\d+)\/fd\/(.+)$/.exec(p);
      const link = m ? options.fds[Number(m[1])]?.[m[2]!] : undefined;
      if (link === undefined) throw new Error(`ENOENT ${p}`);
      return link;
    },
    exec: async () => { throw new Error('no commands on Linux'); },
    isAlive: () => true,
  };
  return { deps, reads };
}

describe('findListeningPidLinux', () => {
  const host = () => linuxDeps({
    comm: { 100: 'MainThread', 200: 'MainThread', 300: 'bash', 400: 'sshd' },
    fds: {
      100: { 0: '/dev/null', 5: 'socket:[7002]', 6: 'socket:[7003]' },
      200: { 0: '/dev/null', 9: 'socket:[7101]', 10: 'anon_inode:[eventpoll]' },
      300: { 3: 'socket:[7001]' },
    },
  });

  it('finds the process holding the listening socket, through IPv4 or IPv6', async () => {
    expect(await findListeningPidLinux(GATEWAY_PORT, host().deps)).toBe(200);
    expect(await findListeningPidLinux(0x0bf8, host().deps)).toBe(100);
  });

  it('looks only inside Node-like processes, so a shell holding the socket is not the answer', async () => {
    const { deps, reads } = host();
    // Inode 7001 (IPv4 listener) is held by pid 300, a bash; the IPv6 listener 7101 is held by pid 200.
    expect(await findListeningPidLinux(GATEWAY_PORT, deps)).toBe(200);
    expect(reads).not.toContain('/proc/300/fd');
    expect(reads).not.toContain('/proc/400/fd');
  });

  it('scans only the candidates a caller already has', async () => {
    const { deps, reads } = host();
    expect(await findListeningPidLinux(GATEWAY_PORT, deps, [100, 200])).toBe(200);
    expect(reads.some((p) => p.endsWith('/comm'))).toBe(false);
  });

  it('skips a process whose open files cannot be listed', async () => {
    const { deps } = linuxDeps({
      comm: { 100: 'MainThread', 200: 'MainThread' },
      fds: { 100: { 9: 'socket:[7101]' }, 200: { 9: 'socket:[7101]' } },
      unreadable: [100],
    });
    expect(await findListeningPidLinux(GATEWAY_PORT, deps)).toBe(200);
  });

  it('is null when nothing listens on the port or no process holds the socket', async () => {
    expect(await findListeningPidLinux(9999, host().deps)).toBeNull();
    expect(await findListeningPidLinux(GATEWAY_PORT, linuxDeps({ comm: { 100: 'MainThread' }, fds: { 100: { 1: 'socket:[1]' } } }).deps)).toBeNull();
  });

  it('never reads a command line, an environment or the executable', async () => {
    const { deps, reads } = host();
    await findListeningPidLinux(GATEWAY_PORT, deps);
    expect(reads.some((p) => /cmdline|environ|\/exe|\/cwd/.test(p))).toBe(false);
  });
});

describe('findListeningPidDarwin', () => {
  it('asks lsof for the process listening on the port', async () => {
    const exec = vi.fn(async () => 'p534\nf248\n');
    const pid = await findListeningPidDarwin(18789, { exec } as unknown as GatewayLookupDeps);
    expect(pid).toBe(534);
    expect(exec).toHaveBeenCalledWith('/usr/sbin/lsof', ['-nP', '-iTCP:18789', '-sTCP:LISTEN', '-Fp']);
  });

  it('is null when lsof finds nothing or fails', async () => {
    expect(await findListeningPidDarwin(1, { exec: async () => { throw new Error('exit 1'); } } as unknown as GatewayLookupDeps)).toBeNull();
    expect(await findListeningPidDarwin(1, { exec: async () => '' } as unknown as GatewayLookupDeps)).toBeNull();
  });
});

describe('gateway candidates', () => {
  it('are Node programs and anything named like the gateway', () => {
    for (const name of ['MainThread', 'node', 'openclaw-gatewa', 'openclaw']) expect(isGatewayCandidate(name)).toBe(true);
    for (const name of ['bash', 'sshd', 'Google Chrome Helper']) expect(isGatewayCandidate(name)).toBe(false);
  });
});

describe('createGatewayLocator', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function locatorOn(opts: Parameters<typeof linuxDeps>[0], extra: { port?: number | null; now?: () => number; alive?: (pid: number) => boolean } = {}) {
    const { deps, reads } = linuxDeps(opts);
    if (extra.alive) deps.isAlive = extra.alive;
    const locator = createGatewayLocator({ port: extra.port === undefined ? GATEWAY_PORT : extra.port, deps, platform: 'linux', now: extra.now });
    return { locator, reads };
  }

  const gatewayHost = { comm: { 200: 'MainThread' }, fds: { 200: { 9: 'socket:[7101]' } } };

  it('finds the gateway and keeps its PID until that process is gone', async () => {
    let alive = true;
    const { locator, reads } = locatorOn(gatewayHost, { alive: () => alive });
    expect(await locator.find()).toBe(200);
    const readsAfterFirst = reads.length;
    expect(await locator.find()).toBe(200);
    expect(await locator.find([{ pid: 200, name: 'node' }])).toBe(200);
    expect(reads).toHaveLength(readsAfterFirst);

    // The process stops existing: the next call looks again, at once.
    alive = false;
    expect(await locator.find()).toBe(200);
    expect(reads.length).toBeGreaterThan(readsAfterFirst);
  });

  it('remembers a miss for a minute, then looks again', async () => {
    let clock = 1_000_000;
    const { locator, reads } = locatorOn({ comm: { 100: 'MainThread' }, fds: { 100: { 1: 'socket:[1]' } } }, { now: () => clock });
    expect(await locator.find()).toBeNull();
    const first = reads.length;
    clock += 30_000;
    expect(await locator.find()).toBeNull();
    expect(reads).toHaveLength(first);
    clock += 31_000;
    expect(await locator.find()).toBeNull();
    expect(reads.length).toBeGreaterThan(first);
  });

  it('shares one scan between concurrent callers', async () => {
    const { locator, reads } = locatorOn(gatewayHost);
    const [a, b] = await Promise.all([locator.find(), locator.find()]);
    expect([a, b]).toEqual([200, 200]);
    expect(reads.filter((p) => p === '/proc/net/tcp')).toHaveLength(1);
  });

  it('does nothing without a local gateway port', async () => {
    const { locator, reads } = locatorOn(gatewayHost, { port: null });
    expect(await locator.find()).toBeNull();
    expect(reads).toHaveLength(0);
  });

  it('uses lsof on a Mac and finds nothing on other platforms', async () => {
    const exec = vi.fn(async () => 'p534\n');
    const mac = createGatewayLocator({ port: 18789, deps: { exec, isAlive: () => true } as unknown as GatewayLookupDeps, platform: 'darwin' });
    expect(await mac.find()).toBe(534);
    expect(await mac.find()).toBe(534);
    expect(exec).toHaveBeenCalledTimes(1);

    const other = createGatewayLocator({ port: 18789, deps: { exec } as unknown as GatewayLookupDeps, platform: 'win32' });
    expect(await other.find()).toBeNull();
  });
});
