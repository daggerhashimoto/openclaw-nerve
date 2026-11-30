/**
 * Parsers for the Linux `/proc` and `/sys` files the host readout uses. Each one
 * takes the file's text and returns plain values, so they are tested against
 * captured files and never touch the disk themselves.
 * @module
 */

import type { CpuTimes, DiskMount, NetCounter, ProcSample, Temperature } from './types.js';
import { dfPercent } from './calc.js';

const KIB = 1024;

function numbers(fields: string[]): number[] {
  return fields.map((f) => Number(f));
}

function cpuTimesFromFields(fields: string[]): CpuTimes | null {
  // user nice system idle iowait irq softirq steal (guest columns are already inside user and nice)
  const n = numbers(fields);
  if (n.length < 4 || n.slice(0, 4).some((v) => !Number.isFinite(v))) return null;
  const at = (i: number): number => (Number.isFinite(n[i]) ? n[i]! : 0);
  return {
    user: at(0),
    nice: at(1),
    system: at(2),
    idle: at(3),
    iowait: n.length > 4 ? at(4) : 0,
    irq: at(5),
    softirq: n.length > 6 ? at(6) : 0,
    steal: n.length > 7 ? at(7) : 0,
  };
}

/** `/proc/stat`: the all-CPU line and one line per core, in tick counters. */
export function parseProcStat(text: string): { total: CpuTimes; cores: CpuTimes[] } | null {
  let total: CpuTimes | null = null;
  const cores: CpuTimes[] = [];
  for (const line of text.split('\n')) {
    const match = /^cpu(\d*)\s+(.*)$/.exec(line);
    if (!match) continue;
    const times = cpuTimesFromFields(match[2]!.trim().split(/\s+/));
    if (!times) continue;
    if (match[1] === '') total = times;
    else cores.push(times);
  }
  return total ? { total, cores } : null;
}

/** `/proc/meminfo` as bytes by key (the file's kB are KiB). */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const match = /^([^:]+):\s+(\d+)(?:\s+kB)?\s*$/.exec(line);
    if (match) out[match[1]!] = Number(match[2]) * (line.trimEnd().endsWith('kB') ? KIB : 1);
  }
  return out;
}

/** `/proc/loadavg`: the 1, 5 and 15 minute load averages. */
export function parseLoadavg(text: string): [number, number, number] | null {
  const fields = text.trim().split(/\s+/).slice(0, 3);
  const [a, b, c] = fields.map(Number);
  return fields.length === 3 && [a, b, c].every((v) => Number.isFinite(v)) ? [a!, b!, c!] : null;
}

/** `/proc/uptime`: seconds since boot. */
export function parseUptime(text: string): number | null {
  const first = text.trim().split(/\s+/)[0];
  const value = first ? Number(first) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** `/proc/vmstat` counters by name; the readout wants `oom_kill`. */
export function parseVmstat(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value !== undefined && Number.isFinite(Number(value))) out[key] = Number(value);
  }
  return out;
}

/** `/proc/net/dev`: cumulative bytes per interface. */
export function parseNetDev(text: string): NetCounter[] {
  const out: NetCounter[] = [];
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const fields = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    // receive: bytes packets errs drop fifo frame compressed multicast, then transmit: bytes ...
    if (!name || fields.length < 9 || !Number.isFinite(fields[0]) || !Number.isFinite(fields[8])) continue;
    out.push({ name, rxBytes: fields[0]!, txBytes: fields[8]! });
  }
  return out;
}

/** Interfaces worth showing: not loopback, not a container's virtual pair. */
export function isUserFacingInterface(name: string): boolean {
  return name !== 'lo' && !/^(veth|docker|br-|virbr|cni|flannel|cali)/.test(name);
}

/** Whole disks, not partitions or virtual layers (partitions would count their disk twice). */
export function isWholeDisk(name: string): boolean {
  return /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name);
}

/** `/proc/diskstats`: cumulative bytes read and written across whole disks (sectors are always 512 bytes). */
export function parseDiskstats(text: string): { readBytes: number; writeBytes: number } | null {
  let readBytes = 0;
  let writeBytes = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    if (!name || !isWholeDisk(name)) continue;
    const sectorsRead = Number(fields[5]);
    const sectorsWritten = Number(fields[9]);
    if (!Number.isFinite(sectorsRead) || !Number.isFinite(sectorsWritten)) continue;
    readBytes += sectorsRead * 512;
    writeBytes += sectorsWritten * 512;
    seen = true;
  }
  return seen ? { readBytes, writeBytes } : null;
}

export interface MountEntry {
  device: string;
  mount: string;
  fsType: string;
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** `/proc/mounts`: one entry per mount; spaces in paths arrive as `\040`. */
export function parseMounts(text: string): MountEntry[] {
  const out: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const [device, mount, fsType] = line.trim().split(/\s+/);
    if (device && mount && fsType) out.push({ device: unescapeMountField(device), mount: unescapeMountField(mount), fsType });
  }
  return out;
}

/** Filesystems that are the kernel's own bookkeeping or an image mounted read-only, not storage. */
const PSEUDO_FS = new Set([
  'proc', 'sysfs', 'devtmpfs', 'devpts', 'cgroup', 'cgroup2', 'securityfs', 'pstore', 'bpf', 'configfs',
  'binfmt_misc', 'autofs', 'debugfs', 'tracefs', 'mqueue', 'hugetlbfs', 'fusectl', 'nsfs', 'efivarfs',
  'rpc_pipefs', 'selinuxfs', 'squashfs', 'iso9660', 'devfs', 'fuse.gvfsd-fuse', 'fuse.portal',
]);

/**
 * Network and FUSE-network filesystems. They are not read at all: a statfs on a mount
 * whose server has stopped answering blocks a thread of Node's pool until the server
 * comes back, and a timeout only gives up waiting for it. A few hung mounts would starve
 * Nerve's own file reads, and the status of someone else's server is not a host resource.
 */
const NETWORK_FS = new Set([
  'nfs', 'nfs4', 'cifs', 'smb', 'smb3', 'smbfs', 'ncpfs', 'afs', 'coda', '9p', 'ceph', 'glusterfs', 'lustre',
  'beegfs', 'orangefs', 'panfs', 'davfs', 'webdav',
  'fuse.sshfs', 'fuse.rclone', 'fuse.s3fs', 'fuse.goofys', 'fuse.gcsfuse', 'fuse.davfs2', 'fuse.glusterfs',
  'fuse.ceph', 'fuse.ceph-fuse', 'fuse.nfs', 'fuse.smbnetfs', 'fuse.curlftpfs', 'fuse.mount-s3',
  'fuse.juicefs', 'fuse.cephfs', 'fuse.s3ql', 'fuse.objectivefs', 'fuse.mfs', 'fuse.moosefs', 'fuse.lizardfs',
  'fuse.weed', 'fuse.seaweedfs', 'fuse.alluxio-fuse', 'fuse.cvmfs2', 'fuse.blobfuse', 'fuse.blobfuse2',
  'fuse.google-drive-ocamlfuse',
]);

export function isNetworkFs(fsType: string): boolean {
  return NETWORK_FS.has(fsType);
}

/** RAM-backed filesystems: their files live in memory, so they belong to the memory readout. */
const RAM_FS = new Set(['tmpfs', 'ramfs']);

/** tmpfs mounts smaller than this (credential stores, mqueues) are not worth a row. */
export const MIN_TMPFS_BYTES = 64 * 1024 * 1024;

export function isRamFs(fsType: string): boolean {
  return RAM_FS.has(fsType);
}

/** True for mounts shown under Disks: local storage, one row per device, no snap or loop images, nothing on the network. */
export function selectDiskMounts(mounts: MountEntry[]): MountEntry[] {
  const seen = new Set<string>();
  const out: MountEntry[] = [];
  for (const entry of mounts) {
    if (PSEUDO_FS.has(entry.fsType) || RAM_FS.has(entry.fsType) || NETWORK_FS.has(entry.fsType)) continue;
    if (entry.device.startsWith('/dev/loop')) continue;
    // A bind mount or a btrfs subvolume repeats its device; the first mount stands for it.
    const key = entry.device.startsWith('/') ? entry.device : `${entry.device}:${entry.mount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

export function selectRamMounts(mounts: MountEntry[]): MountEntry[] {
  return mounts.filter((entry) => RAM_FS.has(entry.fsType));
}

/** The fields of `fs.statfs` the readout reads. */
export interface StatfsLike {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
  files: number;
  ffree: number;
}

/** A mount's usage the way `df` computes it from statfs. */
export function diskFromStatfs(entry: MountEntry, stat: StatfsLike): DiskMount | null {
  if (!(stat.blocks > 0) || !(stat.bsize > 0)) return null;
  const totalBytes = stat.blocks * stat.bsize;
  const usedBytes = (stat.blocks - stat.bfree) * stat.bsize;
  const availableBytes = stat.bavail * stat.bsize;
  const hasInodes = stat.files > 0;
  const inodesUsed = hasInodes ? stat.files - stat.ffree : null;
  return {
    mount: entry.mount,
    fsType: entry.fsType,
    totalBytes,
    usedBytes,
    availableBytes,
    usedPercent: dfPercent(usedBytes, availableBytes),
    inodesTotal: hasInodes ? stat.files : null,
    inodesUsed,
    inodesPercent: hasInodes && inodesUsed !== null ? (inodesUsed / stat.files) * 100 : null,
  };
}

export interface PidStat {
  pid: number;
  comm: string;
  /** Cumulative user plus system CPU time in clock ticks. */
  cpuTicks: number;
  rssPages: number;
}

/** `/proc/<pid>/stat`. The name sits in parentheses and may hold spaces or parentheses itself. */
export function parsePidStat(text: string): PidStat | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 1 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 2).trim().split(/\s+/);
  // After the name: state is field 3, utime 14, stime 15, rss 24 (1-based).
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const rss = Number(rest[21]);
  if (![pid, utime, stime, rss].every(Number.isFinite)) return null;
  return { pid, comm: text.slice(open + 1, close), cpuTicks: utime + stime, rssPages: rss };
}

export function procSampleFromPidStat(stat: PidStat, clockTicksPerSecond: number, pageSize: number): ProcSample {
  return {
    pid: stat.pid,
    name: stat.comm,
    cpuSeconds: stat.cpuTicks / clockTicksPerSecond,
    rssBytes: stat.rssPages * pageSize,
  };
}

/** The `PRETTY_NAME` of `/etc/os-release`, e.g. `Ubuntu 26.04 LTS`. */
export function parseOsRelease(text: string): string | null {
  const match = /^PRETTY_NAME=(.*)$/m.exec(text);
  if (!match) return null;
  const value = match[1]!.trim().replace(/^(["'])(.*)\1$/, '$2');
  return value || null;
}

/** A sysfs temperature file holds millidegrees Celsius. */
export function parseMilliCelsius(text: string): number | null {
  const value = Number(text.trim());
  if (!Number.isFinite(value)) return null;
  const celsius = value / 1000;
  // A sensor that reports nothing reads 0 or a sentinel far outside any real temperature.
  return celsius > -40 && celsius < 150 ? celsius : null;
}

export function temperature(label: string, text: string): Temperature | null {
  const celsius = parseMilliCelsius(text);
  return celsius === null ? null : { label, celsius };
}
