import { describe, expect, it } from 'vitest';
import {
  executableName, memoryFromVmStat, parseCpuTime, parseDfDarwin, parseIoregStatistics, parseNetstatIb, parsePsTable,
  parseSwapUsage, parseVmStat, selectDarwinDisks, isUserFacingDarwinInterface,
} from './darwin-parsers.js';
import { darwinFixture } from './fixtures.js';

// The fixtures are output captured on an Apple silicon Mac (16 GiB, 16 KiB pages).

describe('memory from vm_stat', () => {
  const vm = parseVmStat(darwinFixture('vm_stat'))!;
  const swap = parseSwapUsage(darwinFixture('swapusage'));

  it('takes the page size from the header and the counts from the labels', () => {
    expect(vm.pageSize).toBe(16384);
    expect(vm.pages['Pages wired down']).toBeGreaterThan(0);
    expect(vm.pages['Anonymous pages']).toBeGreaterThan(0);
    expect(vm.pages['Pages occupied by compressor']).toBeGreaterThan(0);
  });

  it('counts app, wired and compressed memory as used, the way Activity Monitor does', () => {
    const total = 16 * 1024 ** 3;
    const memory = memoryFromVmStat(vm, total, swap)!;
    const app = (vm.pages['Anonymous pages']! - vm.pages['Pages purgeable']!) * vm.pageSize;
    expect(memory.wiredBytes).toBe(vm.pages['Pages wired down']! * vm.pageSize);
    expect(memory.compressedBytes).toBe(vm.pages['Pages occupied by compressor']! * vm.pageSize);
    expect(memory.usedBytes).toBe(app + memory.wiredBytes! + memory.compressedBytes!);
    expect(memory.availableBytes).toBe(total - memory.usedBytes);
    expect(memory.usedPercent).toBeCloseTo((memory.usedBytes / total) * 100, 6);
    expect(memory.cachedBytes).toBe((vm.pages['File-backed pages']! + vm.pages['Pages purgeable']!) * vm.pageSize);
    expect(memory.oomKills).toBeNull();
  });

  it('reads swap without a percentage, since macOS grows swap files on demand', () => {
    expect(swap).toEqual({ totalBytes: 5120 * 1024 ** 2, usedBytes: Math.round(4553.06 * 1024 ** 2), usedPercent: null });
    expect(parseSwapUsage('nothing here')).toBeNull();
  });

  it('is null when the output is not vm_stat', () => {
    expect(parseVmStat('command not found')).toBeNull();
    expect(memoryFromVmStat({ pageSize: 16384, pages: {} }, 16 * 1024 ** 3, null)).toBeNull();
  });
});

describe('disks from df -k', () => {
  const rows = parseDfDarwin(darwinFixture('df-kl'));

  it('reads size, used, available and inodes as df prints them', () => {
    const data = rows.find((r) => r.mount === '/System/Volumes/Data')!;
    expect(data.device).toBe('/dev/disk3s5');
    expect(data.totalBytes).toBe(239362496 * 1024);
    expect(data.usedBytes).toBe(Number(/disk3s5\s+\d+\s+(\d+)/.exec(darwinFixture('df-kl'))![1]) * 1024);
    // df rounds this volume to 97%
    expect(Math.round(data.usedPercent)).toBe(97);
    expect(data.inodesTotal).toBeGreaterThan(data.inodesUsed!);
  });

  it('shows the Data volume, hides the sealed system volume and the helper volumes', () => {
    expect(selectDarwinDisks(rows).map((m) => m.mount)).toEqual(['/System/Volumes/Data']);
  });

  it('keeps an external drive, a path with spaces, and falls back to / without a Data volume', () => {
    const external = parseDfDarwin([
      'Filesystem   1024-blocks      Used Available Capacity iused    ifree %iused  Mounted on',
      '/dev/disk4s1    976490576 500000000 476490576    52%  100 4764905760    0%   /Volumes/Backup Drive',
      '/dev/disk1s1s1  100000000  40000000  60000000    40%  900  600000000    0%   /',
      'map auto_home            0         0         0   100%     0          0     -   /System/Volumes/Data/home',
      'devfs                  205       205         0   100%   712          0  100%   /dev',
    ].join('\n'));
    expect(selectDarwinDisks(external).map((m) => m.mount)).toEqual(['/Volumes/Backup Drive', '/']);
  });
});

describe('network from netstat -ibn', () => {
  const counters = parseNetstatIb(darwinFixture('netstat-ibn'));

  it('reads each interface once, including rows that have no address column', () => {
    expect(counters.map((c) => c.name)).toContain('utun4');
    const utun4 = counters.find((c) => c.name === 'utun4')!;
    expect(utun4.rxBytes).toBe(1987239529);
    expect(utun4.txBytes).toBe(64004973);
    expect(counters.filter((c) => c.name === 'en0')).toHaveLength(1);
    const en0 = counters.find((c) => c.name === 'en0')!;
    expect(en0.rxBytes).toBeGreaterThan(1e10);
  });

  it('strips the star of a down interface and keeps wired and wireless ports only for the readout', () => {
    expect(counters.map((c) => c.name)).toContain('gif0');
    expect(counters.filter((c) => isUserFacingDarwinInterface(c.name)).map((c) => c.name)).toEqual(['en3', 'en4', 'en1', 'en2', 'en0']);
  });
});

describe('processes from ps', () => {
  const table = parsePsTable(darwinFixture('ps-axo'));

  it('reads pid, CPU time, resident size and the program name', () => {
    expect(table).toHaveLength(7);
    expect(table[0]).toEqual({ pid: 1, name: 'launchd', cpuSeconds: 11 * 60 + 18.87, rssBytes: 17696 * 1024 });
  });

  it('drops the directory and keeps names that hold spaces', () => {
    const names = table.map((p) => p.name);
    expect(names).toContain('Example App');
    expect(names).toContain('Example Helper (Renderer)');
    expect(names.join('\n')).not.toMatch(/\/Users|someone|Applications/);
    expect(executableName('/usr/bin/node')).toBe('node');
    expect(executableName('openclaw-gateway')).toBe('openclaw-gateway');
  });

  it('reads CPU time with minutes past 60 and with hours', () => {
    expect(table.find((p) => p.pid === 412)!.cpuSeconds).toBe(1234 * 60 + 56.78);
    expect(table.find((p) => p.pid === 4021)!.cpuSeconds).toBeCloseTo(2 * 3600 + 3 * 60 + 4.05, 6);
    expect(parseCpuTime('2-01:00:00')).toBe(2 * 86400 + 3600);
    expect(parseCpuTime('0:00.00')).toBe(0);
    expect(parseCpuTime('x')).toBeNull();
  });
});

describe('disk I/O from ioreg', () => {
  it('sums the byte counters of the storage drivers', () => {
    const io = parseIoregStatistics(darwinFixture('ioreg-statistics'))!;
    expect(io.readBytes).toBeGreaterThan(0);
    expect(io.writeBytes).toBeGreaterThan(0);
    expect(parseIoregStatistics('"Statistics" = {"Bytes (Read)"=10,"Bytes (Write)"=5}\n"Statistics" = {"Bytes (Read)"=1,"Bytes (Write)"=2}'))
      .toEqual({ readBytes: 11, writeBytes: 7 });
    expect(parseIoregStatistics('nothing')).toBeNull();
  });
});
