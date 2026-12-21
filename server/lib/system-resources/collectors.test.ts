import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCollector, createDarwinCollector, createGenericCollector, createLinuxCollector, realDeps, type CollectorDeps,
} from './collectors.js';
import type { StatfsLike } from './linux-parsers.js';
import { darwinFixture, linuxFixture } from './fixtures.js';

const fakeOs: CollectorDeps['os'] = {
  cpus: () => Array.from({ length: 6 }, () => ({
    model: ' Intel Core Processor (Haswell) ',
    speed: 3100,
    times: { user: 1, nice: 0, sys: 1, idle: 8, irq: 0 },
  })),
  hostname: () => 'test-host',
  release: () => '7.0.0-test',
  type: () => 'Linux',
  uptime: () => 100,
  loadavg: () => [0.5, 0.4, 0.3],
  totalmem: () => 16 * 1024 ** 3,
  freemem: () => 4 * 1024 ** 3,
};

const SENTINEL = 'SECRET-ARGUMENT-do-not-send';

function statfsFor(mount: string): StatfsLike {
  const bsize = 4096;
  const df = linuxFixture('df').split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[f.length - 1] === mount);
  const inodes = linuxFixture('df-inodes').split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[f.length - 1] === mount);
  if (!df || !inodes) throw new Error(`no fixture for ${mount}`);
  const [size, used, avail] = [Number(df[2]), Number(df[3]), Number(df[4])];
  return { bsize, blocks: size / bsize, bfree: (size - used) / bsize, bavail: avail / bsize, files: Number(inodes[1]), ffree: Number(inodes[3]) };
}

/** A Linux host assembled from the captured files, which records everything the collector reads. */
function linuxHost(extra: Record<string, string> = {}) {
  const files: Record<string, string> = {
    '/proc/stat': linuxFixture('stat'),
    '/proc/loadavg': linuxFixture('loadavg'),
    '/proc/uptime': linuxFixture('uptime'),
    '/proc/meminfo': linuxFixture('meminfo'),
    '/proc/vmstat': linuxFixture('vmstat'),
    '/proc/net/dev': linuxFixture('net-dev'),
    '/proc/diskstats': linuxFixture('diskstats'),
    '/proc/mounts': linuxFixture('mounts'),
    '/etc/os-release': linuxFixture('os-release'),
    '/proc/2066234/stat': linuxFixture('pid-stat'),
    // A kernel thread (no resident pages) and a process whose command line holds a secret.
    '/proc/2/stat': '2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0 0 0 20 0 1 0 5 0 0 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0',
    '/proc/900/stat': '900 (node) S 1 900 900 0 -1 4194560 100 0 0 0 600 200 0 0 20 0 9 0 5000 1000 4096 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0',
    '/proc/900/cmdline': `node\0--token\0${SENTINEL}\0`,
    // Two Node processes whose own name is MainThread, and one it is not.
    '/proc/910/stat': '910 (MainThread) S 1 910 910 0 -1 4194560 100 0 0 0 100 50 0 0 20 0 9 0 5000 1000 2048 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0',
    '/proc/920/stat': '920 (MainThread) S 1 920 920 0 -1 4194560 100 0 0 0 100 50 0 0 20 0 9 0 5000 1000 1024 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0',
    '/proc/900/environ': `API_KEY=${SENTINEL}\0`,
    ...extra,
  };
  const dirs: Record<string, string[]> = {
    '/proc': ['1', '2', '900', '910', '920', '2066234', 'self', 'cpuinfo', 'meminfo'],
  };
  const links: Record<string, string> = {
    '/proc/910/exe': '/home/someone/.nvm/versions/node/v22.22.3/bin/node',
    '/proc/920/exe': '/usr/lib/node_modules/openclaw/bin/openclaw-gateway (deleted)',
  };
  const reads: string[] = [];
  const execs: string[] = [];
  const read = (path: string): string => {
    reads.push(path);
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT ${path}`);
    return text;
  };
  const deps: CollectorDeps = {
    readFile: async (path) => read(path),
    readFileSync: read,
    readlinkSync: (path) => {
      reads.push(path);
      const link = links[path];
      if (link === undefined) throw new Error(`EACCES ${path}`);
      return link;
    },
    readdir: async (path) => {
      const names = dirs[path];
      if (!names) throw new Error(`ENOENT ${path}`);
      return names;
    },
    statfs: async (path) => statfsFor(path),
    exec: async (file, args) => {
      execs.push([file, ...args].join(' '));
      if (file === 'getconf') return args[0] === 'PAGESIZE' ? '4096\n' : '100\n';
      throw new Error('unexpected command');
    },
    os: fakeOs,
  };
  return { deps, reads, execs, files, dirs };
}

describe('Linux collector', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reads CPU, load and uptime from /proc', async () => {
    const light = await createLinuxCollector(linuxHost().deps).readLight();
    expect(light.cpu!.cores).toHaveLength(6);
    expect(light.cpu!.total.steal).toBe(75582);
    expect(light.load).toEqual([0.24, 0.23, 0.26]);
    expect(light.uptimeSeconds).toBeCloseTo(4772802.42, 2);
  });

  it('reads memory the way free does, plus swap, the OOM count, interfaces and disk I/O', async () => {
    const collector = createLinuxCollector(linuxHost().deps);
    const metered = await collector.readMetered({ detail: false });
    const memory = metered.memory!;
    expect(memory.totalBytes).toBe(11951448 * 1024);
    expect(memory.usedBytes).toBe((11951448 - 7714628) * 1024);
    expect(memory.usedPercent).toBeCloseTo(35.45, 1);
    expect(memory.cachedBytes).toBe((216424 + 2645856 + 522876) * 1024);
    expect(memory.swap).toMatchObject({ totalBytes: 8388604 * 1024, usedBytes: (8388604 - 7513148) * 1024 });
    expect(memory.swap!.usedPercent).toBeCloseTo(10.43, 1);
    expect(memory.oomKills).toBe(2);
    expect(metered.net!.map((n) => n.name)).toEqual(['ens3', 'tailscale0']);
    expect((await collector.readDiskIo())!.writeBytes).toBe(672379142 * 512);
  });

  it('lists real filesystems and the RAM-backed mounts that matter', async () => {
    const disks = (await createLinuxCollector(linuxHost().deps).readDisks())!;
    expect(disks.mounts.map((m) => m.mount)).toEqual(['/', '/boot', '/boot/efi']);
    expect(Math.ceil(disks.mounts[0]!.usedPercent)).toBe(50);
    // /dev/shm (nothing used), /run, /run/user/1000 and /tmp are big enough; the 1 MiB credential stores are not.
    expect(disks.ramMounts!.map((m) => m.mount)).toEqual(['/tmp', '/run', '/run/user/1000', '/dev/shm']);
    expect(disks.ramMounts![0]).toMatchObject({ mount: '/tmp', fsType: 'tmpfs', usedBytes: 160489472 });
  });

  it('never reads a network or FUSE network mount, so a hung server cannot hold a thread', async () => {
    const network = ['nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'fuse.sshfs', 'fuse.rclone', '9p', 'ceph', 'glusterfs', 'afs'];
    const lines = [linuxFixture('mounts').trimEnd(), ...network.map((type) => `remote:/x /mnt/${type} ${type} rw 0 0`)];
    const host = linuxHost({ '/proc/mounts': lines.join('\n') });
    const asked: string[] = [];
    const statfs = host.deps.statfs;
    host.deps.statfs = async (path) => { asked.push(path); return statfs(path); };

    const disks = (await createLinuxCollector(host.deps).readDisks())!;

    expect(disks.mounts.map((m) => m.mount)).toEqual(['/', '/boot', '/boot/efi']);
    expect(asked.filter((path) => path.startsWith('/mnt/'))).toEqual([]);
  });

  it('leaves out a mount whose statfs fails or hangs', async () => {
    vi.useFakeTimers();
    const host = linuxHost();
    host.deps.statfs = async (path) => {
      if (path === '/boot') throw new Error('EIO');
      if (path === '/boot/efi') return new Promise<StatfsLike>(() => {});
      return statfsFor(path);
    };
    const pending = createLinuxCollector(host.deps).readDisks();
    await vi.advanceTimersByTimeAsync(2000);
    const disks = (await pending)!;
    expect(disks.mounts.map((m) => m.mount)).toEqual(['/']);
  });

  it('lists processes by name and PID without ever reading a command line or an environment', async () => {
    const host = linuxHost();
    const table = (await createLinuxCollector(host.deps).readProcesses())!;
    expect(table.map((p) => p.pid).sort((a, b) => a - b)).toEqual([900, 910, 920, 2066234]);
    expect(table.find((p) => p.pid === 900)).toEqual({ pid: 900, name: 'node', cpuSeconds: 8, rssBytes: 4096 * 4096 });
    expect(host.reads.some((path) => /cmdline|environ|\/cwd/.test(path))).toBe(false);
    // The program link is read for the two MainThread processes only, and only its file name leaves.
    expect(host.reads.filter((path) => path.endsWith('/exe')).sort()).toEqual(['/proc/910/exe', '/proc/920/exe']);
    expect(JSON.stringify(table)).not.toContain(SENTINEL);
  });

  it('names a MainThread process by its program, the file name only, and remembers it', async () => {
    const host = linuxHost();
    const collector = createLinuxCollector(host.deps);
    const table = (await collector.readProcesses())!;
    expect(table.find((p) => p.pid === 910)!.name).toBe('node');
    expect(table.find((p) => p.pid === 920)!.name).toBe('openclaw-gateway');
    expect(table.find((p) => p.pid === 900)!.name).toBe('node');
    expect(JSON.stringify(table)).not.toMatch(/someone|\.nvm|\/usr\/lib/);

    const exeReads = () => host.reads.filter((p) => p.endsWith('/exe')).length;
    expect(exeReads()).toBe(2);
    await collector.readProcesses();
    expect(exeReads()).toBe(2);
  });

  it('keeps the thread name when the program cannot be read', async () => {
    const host = linuxHost();
    host.deps.readlinkSync = () => { throw new Error('EACCES'); };
    const table = (await createLinuxCollector(host.deps).readProcesses())!;
    expect(table.find((p) => p.pid === 910)!.name).toBe('MainThread');
  });

  it('reads temperatures from thermal zones and hardware monitors, or reports none', async () => {
    expect(await createLinuxCollector(linuxHost().deps).readTemperatures()).toBeNull();

    const host = linuxHost({
      '/sys/class/thermal/thermal_zone0/type': 'x86_pkg_temp\n',
      '/sys/class/thermal/thermal_zone0/temp': '47000\n',
      '/sys/class/hwmon/hwmon1/name': 'nvme\n',
      '/sys/class/hwmon/hwmon1/temp1_input': '38850\n',
      '/sys/class/hwmon/hwmon1/temp1_label': 'Composite\n',
      '/sys/class/hwmon/hwmon1/temp2_input': 'n/a\n',
    });
    host.dirs['/sys/class/thermal'] = ['cooling_device0', 'thermal_zone0'];
    host.dirs['/sys/class/hwmon'] = ['hwmon1'];
    host.dirs['/sys/class/hwmon/hwmon1'] = ['name', 'temp1_input', 'temp1_label', 'temp2_input'];
    expect(await createLinuxCollector(host.deps).readTemperatures()).toEqual([
      { label: 'x86_pkg_temp', celsius: 47 },
      { label: 'nvme Composite', celsius: 38.85 },
    ]);
  });

  it('reports the OS and kernel', async () => {
    const info = await createLinuxCollector(linuxHost().deps).readStatic();
    expect(info).toEqual({ hostname: 'test-host', os: 'Ubuntu 26.04 LTS', kernel: 'Linux 7.0.0-test', cpuModel: 'Intel Core Processor (Haswell)', cores: 6 });
  });

  it('turns a missing file into a null group, never an error', async () => {
    const host = linuxHost();
    delete host.files['/proc/meminfo'];
    delete host.files['/proc/mounts'];
    const collector = createLinuxCollector(host.deps);
    expect((await collector.readMetered({ detail: true })).memory).toBeNull();
    expect(await collector.readDisks()).toBeNull();
  });
});

describe('macOS collector', () => {
  function macHost(overrides: Record<string, string | Error> = {}) {
    const outputs: Record<string, string> = {
      '/usr/bin/vm_stat': darwinFixture('vm_stat'),
      '/usr/sbin/sysctl vm.swapusage': `vm.swapusage: total = 5120.00M  used = 4553.06M  free = 566.94M  (encrypted)\n`,
      '/usr/sbin/netstat -ibn': darwinFixture('netstat-ibn'),
      '/usr/sbin/ioreg -c IOBlockStorageDriver -r -w0 -d1': darwinFixture('ioreg-statistics'),
      '/bin/df -kl': darwinFixture('df-kl'),
      '/bin/ps -axo pid=,time=,rss=,comm=': darwinFixture('ps-axo'),
      '/usr/bin/sw_vers -productVersion': '26.3\n',
    };
    const execs: string[] = [];
    const deps: CollectorDeps = {
      readFile: async () => { throw new Error('no /proc on a Mac'); },
      readFileSync: () => { throw new Error('no /proc on a Mac'); },
      readlinkSync: () => { throw new Error('no /proc on a Mac'); },
      readdir: async () => { throw new Error('no /proc on a Mac'); },
      statfs: async () => { throw new Error('unused'); },
      exec: async (file, args) => {
        const key = [file, ...args].join(' ');
        execs.push(key);
        const override = overrides[key];
        if (override instanceof Error) throw override;
        const out = override ?? outputs[key];
        if (out === undefined) throw new Error(`unexpected command ${key}`);
        return out;
      },
      os: { ...fakeOs, type: () => 'Darwin', release: () => '25.3.0', totalmem: () => 16 * 1024 ** 3 },
    };
    return { deps, execs };
  }

  it('reads memory, swap, interfaces and disk I/O from the system tools for the detail view', async () => {
    const collector = createDarwinCollector(macHost().deps);
    const metered = await collector.readMetered({ detail: true });
    expect(metered.memory!.totalBytes).toBe(16 * 1024 ** 3);
    expect(metered.memory!.wiredBytes).toBeGreaterThan(0);
    expect(metered.memory!.swap!.usedPercent).toBeNull();
    expect(metered.net!.map((n) => n.name)).toEqual(['en3', 'en4', 'en1', 'en2', 'en0']);
    expect((await collector.readDiskIo())!.readBytes).toBeGreaterThan(0);
  });

  it('starts only vm_stat while just the status bar reads, since each tool costs CPU', async () => {
    const host = macHost();
    const metered = await createDarwinCollector(host.deps).readMetered({ detail: false });
    expect(host.execs).toEqual(['/usr/bin/vm_stat']);
    expect(metered.memory!.usedPercent).toBeGreaterThan(0);
    expect(metered.memory!.swap).toBeNull();
    expect(metered.net).toBeNull();
  });

  it('shows the Data volume and names the OS', async () => {
    const collector = createDarwinCollector(macHost().deps);
    expect((await collector.readDisks())!.mounts.map((m) => m.mount)).toEqual(['/System/Volumes/Data']);
    expect((await collector.readStatic()).os).toBe('macOS 26.3');
    expect(await collector.readTemperatures()).toBeNull();
  });

  it('asks ps for the program name only, never the arguments', async () => {
    const host = macHost();
    const table = (await createDarwinCollector(host.deps).readProcesses())!;
    const psCall = host.execs.find((e) => e.startsWith('/bin/ps'))!;
    expect(psCall).toBe('/bin/ps -axo pid=,time=,rss=,comm=');
    expect(psCall).not.toMatch(/args|command|\bcommand=|-E|eww/);
    expect(table.find((p) => p.pid === 4021)!.name).toBe('openclaw-gateway');
  });

  it('keeps going when one tool fails', async () => {
    const collector = createDarwinCollector(macHost({ '/usr/bin/vm_stat': new Error('boom'), '/usr/sbin/netstat -ibn': new Error('boom') }).deps);
    const metered = await collector.readMetered({ detail: true });
    expect(metered.memory).toBeNull();
    expect(metered.net).toBeNull();
    expect(await collector.readDiskIo()).not.toBeNull();
  });

  it('reads CPU from the os module, with no iowait or steal', async () => {
    const light = await createDarwinCollector(macHost().deps).readLight();
    expect(light.cpu!.cores).toHaveLength(6);
    expect(light.cpu!.total).toMatchObject({ user: 6, system: 6, idle: 48, iowait: null, steal: null });
  });
});

describe('generic collector and platform choice', () => {
  it('serves CPU, load and plain memory from the os module and nothing else', async () => {
    const collector = createGenericCollector({ ...linuxHost().deps, os: { ...fakeOs, type: () => 'Windows_NT' } });
    expect((await collector.readLight()).load).toEqual([0.5, 0.4, 0.3]);
    const metered = await collector.readMetered({ detail: true });
    expect(metered.memory).toMatchObject({ totalBytes: 16 * 1024 ** 3, usedBytes: 12 * 1024 ** 3, usedPercent: 75 });
    expect(metered.net).toBeNull();
    expect(await collector.readDiskIo()).toBeNull();
    expect(await collector.readDisks()).toBeNull();
    expect(await collector.readProcesses()).toBeNull();
  });

  it('picks the collector by platform', () => {
    const { deps } = linuxHost();
    expect(createCollector('linux', deps).platform).toBe('linux');
    expect(createCollector('darwin', deps).platform).toBe('darwin');
    expect(createCollector('win32', deps).platform).toBe('linux');
  });

  it('forces LC_ALL=C and LANG=C in realDeps.exec regardless of host locale', async () => {
    const origLcAll = process.env.LC_ALL;
    const origLang = process.env.LANG;
    process.env.LC_ALL = 'de_DE.UTF-8';
    process.env.LANG = 'fr_FR.UTF-8';
    try {
      const out = await realDeps.exec(process.execPath, [
        '-e',
        'process.stdout.write(`${process.env.LC_ALL}|${process.env.LANG}`)',
      ]);
      expect(out).toBe('C|C');
    } finally {
      if (origLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = origLcAll;
      if (origLang === undefined) delete process.env.LANG;
      else process.env.LANG = origLang;
    }
  });
});
