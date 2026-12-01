import { describe, expect, it } from 'vitest';
import {
  diskFromStatfs, isUserFacingInterface, isWholeDisk, parseDiskstats, parseLoadavg, parseMeminfo, parseMilliCelsius,
  parseMounts, parseNetDev, parseOsRelease, parsePidStat, parseProcStat, parseUptime, parseVmstat, procSampleFromPidStat,
  isNetworkFs, selectDiskMounts, selectRamMounts, temperature, type StatfsLike,
} from './linux-parsers.js';
import { linuxFixture } from './fixtures.js';

// The fixtures are real files from a 6-core Linux VPS.

describe('parseProcStat', () => {
  it('reads the all-CPU line and one line per core', () => {
    const stat = parseProcStat(linuxFixture('stat'))!;
    expect(stat.cores).toHaveLength(6);
    expect(stat.total).toEqual({
      user: 23047908, nice: 182841, system: 3788105, idle: 2831193726, iowait: 342741, irq: 0, softirq: 122204, steal: 75582,
    });
    expect(stat.cores[5]).toMatchObject({ user: 3490287, idle: 472588658, steal: 8777 });
  });

  it('reads an older kernel that stops after the iowait column', () => {
    const stat = parseProcStat('cpu  10 0 5 100 7\ncpu0 10 0 5 100 7\n')!;
    expect(stat.total).toMatchObject({ user: 10, system: 5, idle: 100, iowait: 7, irq: 0, softirq: 0, steal: 0 });
  });

  it('is null without a cpu line', () => {
    expect(parseProcStat('btime 1\n')).toBeNull();
  });
});

describe('parseMeminfo', () => {
  const info = parseMeminfo(linuxFixture('meminfo'));

  it('turns kB into bytes and keeps unitless counters as they are', () => {
    expect(info['MemTotal']).toBe(11951448 * 1024);
    expect(info['MemAvailable']).toBe(7714628 * 1024);
    expect(info['SwapTotal']).toBe(8388604 * 1024);
    expect(info['HugePages_Total']).toBe(0);
  });

  it('gives the numbers `free` shows', () => {
    const used = info['MemTotal']! - info['MemAvailable']!;
    expect(used / 1024 ** 3).toBeCloseTo(4.04, 2);
    const buffCache = info['Buffers']! + info['Cached']! + info['SReclaimable']!;
    expect(buffCache / 1024 ** 3).toBeCloseTo(3.23, 2);
  });
});

describe('small /proc files', () => {
  it('parses load, uptime and vmstat counters', () => {
    expect(parseLoadavg(linuxFixture('loadavg'))).toEqual([0.24, 0.23, 0.26]);
    expect(parseUptime(linuxFixture('uptime'))).toBeCloseTo(4772802.42, 2);
    expect(parseVmstat(linuxFixture('vmstat'))['oom_kill']).toBe(2);
    expect(parseLoadavg('nonsense')).toBeNull();
    expect(parseUptime('')).toBeNull();
  });

  it('reads the pretty OS name', () => {
    expect(parseOsRelease(linuxFixture('os-release'))).toBe('Ubuntu 26.04 LTS');
    expect(parseOsRelease("PRETTY_NAME='Alpine Linux v3.22'\n")).toBe('Alpine Linux v3.22');
    expect(parseOsRelease('NAME=x\n')).toBeNull();
  });
});

describe('network', () => {
  const counters = parseNetDev(linuxFixture('net-dev'));

  it('reads the receive and transmit bytes of each interface', () => {
    expect(counters.map((c) => c.name)).toEqual(['lo', 'ens3', 'tailscale0']);
    expect(counters[1]).toEqual({ name: 'ens3', rxBytes: 30094015388, txBytes: 16347748116 });
  });

  it('leaves out loopback and container plumbing', () => {
    expect(counters.filter((c) => isUserFacingInterface(c.name)).map((c) => c.name)).toEqual(['ens3', 'tailscale0']);
    expect(isUserFacingInterface('veth1a2b')).toBe(false);
    expect(isUserFacingInterface('docker0')).toBe(false);
    expect(isUserFacingInterface('wlan0')).toBe(true);
  });
});

describe('disk I/O', () => {
  it('counts whole disks only, so a partition is not counted twice', () => {
    const io = parseDiskstats(linuxFixture('diskstats'))!;
    // sda: 6398294629 sectors read and 672379142 written, 512 bytes each; sda1, sda13 and sda15 are partitions.
    expect(io.readBytes).toBe(6398294629 * 512);
    expect(io.writeBytes).toBe(672379142 * 512);
  });

  it('knows disks from partitions and virtual devices', () => {
    for (const disk of ['sda', 'vdb', 'xvda', 'nvme0n1', 'mmcblk0']) expect(isWholeDisk(disk)).toBe(true);
    for (const other of ['sda1', 'nvme0n1p2', 'mmcblk0p1', 'loop0', 'dm-0', 'md0', 'zram0']) expect(isWholeDisk(other)).toBe(false);
    expect(parseDiskstats('   7  0 loop0 1 0 2 0 0 0 0 0 0 0 0\n')).toBeNull();
  });
});

describe('mounts', () => {
  const mounts = parseMounts(linuxFixture('mounts'));

  it('keeps only real storage under Disks', () => {
    expect(selectDiskMounts(mounts).map((m) => m.mount)).toEqual(['/', '/boot', '/boot/efi']);
  });

  it('lists the RAM-backed mounts apart', () => {
    const ram = selectRamMounts(mounts).map((m) => m.mount);
    expect(ram).toEqual(expect.arrayContaining(['/tmp', '/run', '/dev/shm', '/run/user/1000']));
    expect(ram).not.toContain('/');
  });

  it('decodes spaces escaped in a mount path and skips repeats of one device', () => {
    const parsed = parseMounts([
      '/dev/sdb1 /mnt/My\\040Disk ext4 rw 0 0',
      '/dev/sdb1 /srv/bind ext4 rw 0 0',
      '/dev/loop3 /snap/core/1 squashfs ro 0 0',
      'server:/export /mnt/nfs nfs4 rw 0 0',
    ].join('\n'));
    expect(parsed[0]!.mount).toBe('/mnt/My Disk');
    expect(selectDiskMounts(parsed).map((m) => m.mount)).toEqual(['/mnt/My Disk']);
  });

  it('leaves out network and FUSE network filesystems, whose statfs can hang', () => {
    const network = ['nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'fuse.sshfs', 'fuse.rclone', '9p', 'ceph', 'glusterfs', 'afs'];
    const parsed = parseMounts([
      '/dev/sda1 / ext4 rw 0 0',
      ...network.map((type) => `remote:/${type} /mnt/${type} ${type} rw 0 0`),
    ].join('\n'));
    expect(selectDiskMounts(parsed).map((m) => m.mount)).toEqual(['/']);
    expect(network.every(isNetworkFs)).toBe(true);
    expect(isNetworkFs('ext4')).toBe(false);
    expect(isNetworkFs('fuse.mergerfs')).toBe(false);
  });

  it('leaves out the object-store and distributed FUSE filesystems too, JuiceFS among them', () => {
    const remote = ['fuse.juicefs', 'fuse.cephfs', 'fuse.s3ql', 'fuse.moosefs', 'fuse.seaweedfs', 'fuse.cvmfs2', 'fuse.blobfuse2'];
    const parsed = parseMounts([
      '/dev/sda1 / ext4 rw 0 0',
      'JuiceFS:vol /mnt/jfs fuse.juicefs rw 0 0',
      ...remote.map((type) => `remote /mnt/${type} ${type} rw 0 0`),
      'mergerfs /mnt/pool fuse.mergerfs rw 0 0',
    ].join('\n'));
    // The local union filesystem stays; every remote one goes.
    expect(selectDiskMounts(parsed).map((m) => m.mount)).toEqual(['/', '/mnt/pool']);
    expect(remote.every(isNetworkFs)).toBe(true);
  });
});

/** The statfs a mount would answer, rebuilt from the captured `df` and `df -i` output. */
function statfsFromDf(mount: string): StatfsLike {
  const bsize = 4096;
  const row = linuxFixture('df').split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[f.length - 1] === mount)!;
  const [, , size, used, avail] = row.map((v, i) => (i >= 2 && i <= 4 ? Number(v) : v)) as [string, string, number, number, number];
  const inodes = linuxFixture('df-inodes').split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[f.length - 1] === mount)!;
  return {
    bsize,
    blocks: size / bsize,
    bfree: (size - used) / bsize,
    bavail: avail / bsize,
    files: Number(inodes[1]),
    ffree: Number(inodes[3]),
  };
}

describe('diskFromStatfs', () => {
  const root = { device: '/dev/sda1', mount: '/', fsType: 'ext4' };

  it('reproduces df for the root filesystem', () => {
    const disk = diskFromStatfs(root, statfsFromDf('/'))!;
    expect(disk.totalBytes).toBe(102915489792);
    expect(disk.usedBytes).toBe(51156316160);
    expect(disk.availableBytes).toBe(51742396416);
    expect(Math.ceil(disk.usedPercent)).toBe(50);
    expect(disk.inodesTotal).toBe(12418560);
    expect(disk.inodesUsed).toBe(990764);
    expect(Math.round(disk.inodesPercent!)).toBe(8);
  });

  it('leaves inodes out for a filesystem that has none to count (vfat)', () => {
    const disk = diskFromStatfs({ device: '/dev/sda15', mount: '/boot/efi', fsType: 'vfat' }, statfsFromDf('/boot/efi'))!;
    expect(Math.ceil(disk.usedPercent)).toBe(7);
    expect(disk.inodesTotal).toBeNull();
    expect(disk.inodesPercent).toBeNull();
  });

  it('is null for an empty filesystem', () => {
    expect(diskFromStatfs(root, { bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 })).toBeNull();
  });
});

describe('parsePidStat', () => {
  it('reads CPU ticks and resident pages', () => {
    const stat = parsePidStat(linuxFixture('pid-stat'))!;
    expect(stat).toMatchObject({ pid: 2066234, comm: 'cat', cpuTicks: 0, rssPages: 1910 });
    expect(procSampleFromPidStat(stat, 100, 4096)).toEqual({ pid: 2066234, name: 'cat', cpuSeconds: 0, rssBytes: 1910 * 4096 });
  });

  it('survives a name with spaces and parentheses', () => {
    const line = '812 (Web Content (x)) S 1 812 812 0 -1 4194560 100 0 0 0 150 50 0 0 20 0 9 0 5000 1000 321 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0';
    const stat = parsePidStat(line)!;
    expect(stat.comm).toBe('Web Content (x)');
    expect(stat.cpuTicks).toBe(200);
    expect(stat.rssPages).toBe(321);
  });

  it('is null for a line that is cut short', () => {
    expect(parsePidStat('812 (x) S 1')).toBeNull();
    expect(parsePidStat('garbage')).toBeNull();
  });
});

describe('temperatures', () => {
  it('reads millidegrees', () => {
    expect(parseMilliCelsius('54250\n')).toBe(54.25);
    expect(temperature('cpu-thermal', '61000')).toEqual({ label: 'cpu-thermal', celsius: 61 });
  });

  it('drops a sensor that reports nothing real', () => {
    expect(parseMilliCelsius('0\n')).toBe(0);
    expect(parseMilliCelsius('-274000')).toBeNull();
    expect(parseMilliCelsius('n/a')).toBeNull();
    expect(temperature('x', 'n/a')).toBeNull();
  });
});
