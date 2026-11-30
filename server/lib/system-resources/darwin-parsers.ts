/**
 * Parsers for what macOS prints: `vm_stat`, `sysctl vm.swapusage`, `df -k`,
 * `netstat -ib`, `ps` and the I/O statistics of `ioreg`. Each takes the
 * command's text and returns plain values.
 * @module
 */

import type { DiskMount, MemoryInfo, NetCounter, ProcSample, SwapInfo } from './types.js';
import { dfPercent, percentOf } from './calc.js';

const MIB = 1024 * 1024;

/** `vm_stat` as page counts by label, plus the page size from its header. */
export function parseVmStat(text: string): { pageSize: number; pages: Record<string, number> } | null {
  const header = /page size of (\d+) bytes/.exec(text);
  if (!header) return null;
  const pages: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const match = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (match) pages[match[1]!] = Number(match[2]);
  }
  return { pageSize: Number(header[1]), pages };
}

/**
 * Memory the way Activity Monitor counts it: app memory (anonymous pages that are
 * not purgeable) plus wired plus compressed. That is memory a program holds and
 * the system cannot simply drop. `top`'s PhysMem "used" also counts every cached
 * file, which on a Mac that has been up for days is nearly all of it.
 */
export function memoryFromVmStat(
  vm: { pageSize: number; pages: Record<string, number> },
  totalBytes: number,
  swap: SwapInfo | null,
): MemoryInfo | null {
  const { pageSize, pages } = vm;
  const anonymous = pages['Anonymous pages'];
  const wired = pages['Pages wired down'];
  const compressor = pages['Pages occupied by compressor'];
  if (anonymous === undefined || wired === undefined || compressor === undefined || !(totalBytes > 0)) return null;
  const purgeable = pages['Pages purgeable'] ?? 0;
  const fileBacked = pages['File-backed pages'];
  const wiredBytes = wired * pageSize;
  const compressedBytes = compressor * pageSize;
  const usedBytes = Math.min(totalBytes, Math.max(0, anonymous - purgeable) * pageSize + wiredBytes + compressedBytes);
  return {
    totalBytes,
    usedBytes,
    availableBytes: totalBytes - usedBytes,
    usedPercent: percentOf(usedBytes, totalBytes),
    cachedBytes: fileBacked === undefined ? null : (fileBacked + purgeable) * pageSize,
    wiredBytes,
    compressedBytes,
    swap,
    tmpfs: null,
    oomKills: null,
  };
}

/** `sysctl vm.swapusage`: macOS grows swap files on demand, so the total is only what exists now. */
export function parseSwapUsage(text: string): SwapInfo | null {
  const total = /total = ([\d.]+)M/.exec(text);
  const used = /used = ([\d.]+)M/.exec(text);
  if (!total || !used) return null;
  return { totalBytes: Math.round(Number(total[1]) * MIB), usedBytes: Math.round(Number(used[1]) * MIB), usedPercent: null };
}

/**
 * `df -k` rows. The filesystem may hold spaces and the mount point may too, so
 * the numeric columns in the middle anchor each row.
 */
export function parseDfDarwin(text: string): Array<DiskMount & { device: string }> {
  const out: Array<DiskMount & { device: string }> = [];
  for (const line of text.split('\n')) {
    const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(\/.*)$/.exec(line.trim());
    if (!match) continue;
    const [, device, blocks, used, avail, iused, ifree, mount] = match;
    const totalBytes = Number(blocks) * 1024;
    const usedBytes = Number(used) * 1024;
    const availableBytes = Number(avail) * 1024;
    const inodesUsed = Number(iused);
    const inodesTotal = inodesUsed + Number(ifree);
    out.push({
      device: device!,
      mount: mount!,
      fsType: null,
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent: dfPercent(usedBytes, availableBytes),
      inodesTotal: inodesTotal > 0 ? inodesTotal : null,
      inodesUsed: inodesTotal > 0 ? inodesUsed : null,
      inodesPercent: inodesTotal > 0 ? (inodesUsed / inodesTotal) * 100 : null,
    });
  }
  return out;
}

/** The APFS volumes macOS mounts for its own use; only Data holds the user's files. */
const MAC_SYSTEM_VOLUMES = '/System/Volumes/';
export const MAC_DATA_VOLUME = '/System/Volumes/Data';

/**
 * The volumes worth a row: real devices, the Data volume instead of the sealed
 * system volume at `/` (which sits at a fixed size whatever the user does), no
 * helper volumes (VM, Preboot, Update, ...) and no snapshots mounted for updates.
 */
export function selectDarwinDisks(rows: Array<DiskMount & { device: string }>): DiskMount[] {
  const hasData = rows.some((row) => row.mount === MAC_DATA_VOLUME);
  const seen = new Set<string>();
  const out: DiskMount[] = [];
  for (const { device, ...mount } of rows) {
    if (!device.startsWith('/dev/')) continue;
    if (mount.mount.startsWith(MAC_SYSTEM_VOLUMES) && mount.mount !== MAC_DATA_VOLUME) continue;
    if (mount.mount === '/' && hasData) continue;
    if (seen.has(device)) continue;
    seen.add(device);
    out.push(mount);
  }
  return out;
}

/** `netstat -ibn`: one `<Link#>` row per interface holds its byte counters; rows without an address have one column fewer, so count from the right. */
export function parseNetstatIb(text: string): NetCounter[] {
  const out: NetCounter[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.includes('<Link#')) continue;
    const fields = line.trim().split(/\s+/);
    const name = fields[0]!.replace(/\*$/, '');
    // ... Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
    const tail = fields.slice(-7).map(Number);
    if (tail.length < 7 || !Number.isFinite(tail[2]) || !Number.isFinite(tail[5]) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, rxBytes: tail[2]!, txBytes: tail[5]! });
  }
  return out;
}

/** Interfaces worth showing on a Mac: not loopback, tunnels, Apple's peer-to-peer and bridge plumbing. */
export function isUserFacingDarwinInterface(name: string): boolean {
  return /^en\d+$/.test(name);
}

/** CPU time as `[dd-][[hh:]mm:]ss[.cc]`, in seconds. */
export function parseCpuTime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(?:(\d+):)?(\d+):)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const [, days, hours, minutes, seconds, fraction] = match;
  const frac = fraction ? Number(`0.${fraction}`) : 0;
  return Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds) + frac;
}

/** The program's file name from the path `ps -o comm` prints; the directory (a home folder, say) never leaves the host. */
export function executableName(comm: string): string {
  const trimmed = comm.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** `ps -axo pid=,time=,rss=,comm=`; comm is last because it may hold spaces. */
export function parsePsTable(text: string): ProcSample[] {
  const out: ProcSample[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const cpuSeconds = parseCpuTime(match[2]!);
    if (cpuSeconds === null) continue;
    out.push({ pid: Number(match[1]), name: executableName(match[4]!), cpuSeconds, rssBytes: Number(match[3]) * 1024 });
  }
  return out;
}

/** `ioreg -c IOBlockStorageDriver` statistics lines: cumulative bytes read and written, summed over the drivers. */
export function parseIoregStatistics(text: string): { readBytes: number; writeBytes: number } | null {
  let readBytes = 0;
  let writeBytes = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const read = /"Bytes \(Read\)"=(\d+)/.exec(line);
    const write = /"Bytes \(Write\)"=(\d+)/.exec(line);
    if (!read || !write) continue;
    readBytes += Number(read[1]);
    writeBytes += Number(write[1]);
    seen = true;
  }
  return seen ? { readBytes, writeBytes } : null;
}
