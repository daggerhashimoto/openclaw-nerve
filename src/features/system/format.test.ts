import { describe, expect, it } from 'vitest';
import {
  formatBytes, formatPercent, formatRate, formatUptime, levelWord, primaryMount, resourceLevel, summaryFromSnapshot,
  temperatureLevel,
} from './format';
import type { DiskMount, ResourcesSnapshot } from './types';

function mount(path: string, usedPercent: number): DiskMount {
  return { mount: path, fsType: null, totalBytes: 100, usedBytes: usedPercent, availableBytes: 100 - usedPercent, usedPercent, inodesTotal: null, inodesUsed: null, inodesPercent: null };
}

describe('resourceLevel', () => {
  it('is quiet below 85, the operator colour from 85 and red from 95', () => {
    expect(resourceLevel(0)).toBe('ok');
    expect(resourceLevel(84.4)).toBe('ok');
    expect(resourceLevel(85)).toBe('warning');
    expect(resourceLevel(94.4)).toBe('warning');
    expect(resourceLevel(95)).toBe('critical');
    expect(resourceLevel(100)).toBe('critical');
  });

  it('judges the figure as it is shown, so a label that reads 85% is never uncoloured', () => {
    expect(formatPercent(84.6)).toBe('85%');
    expect(resourceLevel(84.6)).toBe('warning');
  });

  it('treats a missing figure as fine', () => {
    expect(resourceLevel(null)).toBe('ok');
    expect(resourceLevel(undefined)).toBe('ok');
  });

  it('says the state in words', () => {
    expect(levelWord('ok')).toBe('');
    expect(levelWord('warning')).toBe('high');
    expect(levelWord('critical')).toBe('critical');
  });

  it('colours temperatures at 85 and 95 degrees', () => {
    expect(temperatureLevel(60)).toBe('ok');
    expect(temperatureLevel(85)).toBe('warning');
    expect(temperatureLevel(96)).toBe('critical');
  });
});

describe('formatting', () => {
  it('prints binary units the way free and df do', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.50 KiB');
    expect(formatBytes(160489472)).toBe('153 MiB');
    expect(formatBytes(4236820 * 1024)).toBe('4.04 GiB');
    expect(formatBytes(102915489792)).toBe('95.8 GiB');
    expect(formatBytes(-1)).toBe('0 B');
  });

  it('prints rates, percents and uptime', () => {
    expect(formatRate(2048)).toBe('2.00 KiB/s');
    expect(formatRate(null)).toBe('');
    expect(formatPercent(23.4)).toBe('23%');
    expect(formatPercent(4.26)).toBe('4.3%');
    expect(formatPercent(null)).toBe('');
    expect(formatUptime(4772802)).toBe('55d 5h');
    expect(formatUptime(3 * 3600 + 20 * 60 + 5)).toBe('3h 20m');
    expect(formatUptime(240)).toBe('4m');
  });
});

describe('summaryFromSnapshot', () => {
  const base: ResourcesSnapshot = {
    platform: 'linux', sampledAt: 5, intervalMs: 2000, historyWindowMs: 900000,
    cpu: { percent: 23, perCore: null, cores: 2, model: null, load: null, iowait: null, steal: null },
    memory: { totalBytes: 100, usedBytes: 61, availableBytes: 39, usedPercent: 61, cachedBytes: null, wiredBytes: null, compressedBytes: null, swap: null, tmpfs: null, oomKills: null },
    disks: { mounts: [mount('/boot', 90), mount('/', 48)], readBytesPerSec: null, writeBytesPerSec: null },
    network: null, processes: null,
    host: { hostname: null, os: null, kernel: null, uptimeSeconds: null, nodeVersion: 'v22', temperatures: null },
  };

  it('reports CPU, memory and the root disk', () => {
    expect(summaryFromSnapshot(base)).toEqual({ sampledAt: 5, cpuPercent: 23, memoryPercent: 61, disk: { mount: '/', percent: 48 } });
  });

  it('prefers the Data volume on a Mac and leaves out what is missing', () => {
    expect(primaryMount([mount('/', 74), mount('/System/Volumes/Data', 97)])!.mount).toBe('/System/Volumes/Data');
    expect(summaryFromSnapshot({ ...base, cpu: null, memory: null, disks: null })).toEqual({ sampledAt: 5, cpuPercent: null, memoryPercent: null, disk: null });
  });
});
