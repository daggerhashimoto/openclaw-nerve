/**
 * Shapes shared by the host metrics collectors, the sampler and the route.
 *
 * Every field a platform cannot provide is `null`, never missing or zero, so
 * the client can hide it. Bytes are plain numbers (a double holds 8 PiB exactly).
 * @module
 */

/** Cumulative CPU time counters, in any one unit (clock ticks or milliseconds). */
export interface CpuTimes {
  user: number;
  nice: number;
  system: number;
  idle: number;
  irq: number;
  /** `null` where the platform has no such counter (macOS). */
  iowait: number | null;
  softirq: number | null;
  steal: number | null;
}

/** One filesystem as `df` would report it. */
export interface DiskMount {
  mount: string;
  fsType: string | null;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  /** `used / (used + available)`, df's own Capacity column, 0 to 100. */
  usedPercent: number;
  inodesTotal: number | null;
  inodesUsed: number | null;
  inodesPercent: number | null;
}

export interface SwapInfo {
  totalBytes: number;
  usedBytes: number;
  /** `null` where swap grows on demand (macOS), so a percentage would mislead. */
  usedPercent: number | null;
}

/** Memory in the sense of `free`: used is total minus what a program could still claim. */
export interface MemoryInfo {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  /** Buffers plus page cache (Linux) or file-backed pages (macOS). */
  cachedBytes: number | null;
  /** macOS only: wired and compressed memory, so the figure reconciles with `top`. */
  wiredBytes: number | null;
  compressedBytes: number | null;
  swap: SwapInfo | null;
  /** RAM-backed filesystems such as /tmp: their files are held in memory. `null` where the platform has none to report. */
  tmpfs: DiskMount[] | null;
  /** Processes the kernel's OOM killer has ended since boot (Linux). */
  oomKills: number | null;
}

export interface NetCounter {
  name: string;
  rxBytes: number;
  txBytes: number;
}

/** One process at one moment. Name and PID only: never a command line, argument or environment. */
export interface ProcSample {
  pid: number;
  /** Executable name without any path, e.g. `node`. */
  name: string;
  /** Cumulative CPU seconds (user plus system). */
  cpuSeconds: number;
  rssBytes: number;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  /** Percent of one core, as `top` shows it; `null` until two samples exist. */
  cpuPercent: number | null;
  memoryBytes: number;
}

export interface Temperature {
  label: string;
  celsius: number;
}

export interface CpuInfo {
  /** Total busy percent, 0 to 100; `null` until two samples exist. */
  percent: number | null;
  perCore: number[] | null;
  cores: number;
  model: string | null;
  load: [number, number, number] | null;
  iowait: number | null;
  steal: number | null;
}

export interface NetworkInfo {
  interfaces: Array<{ name: string; rxBytesPerSec: number | null; txBytesPerSec: number | null }>;
}

export interface DisksInfo {
  mounts: DiskMount[];
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
}

export interface ProcessesInfo {
  /** This server. */
  nerve: ProcessInfo | null;
  /** The OpenClaw gateway, when it runs on this host. */
  gateway: ProcessInfo | null;
  topCpu: ProcessInfo[];
  topMemory: ProcessInfo[];
}

export interface HostInfo {
  hostname: string | null;
  os: string | null;
  kernel: string | null;
  uptimeSeconds: number | null;
  nodeVersion: string;
  temperatures: Temperature[] | null;
}

/** One sparkline point; every series is a percent except the byte rates. */
export interface HistoryPoint {
  /** Epoch ms of the sample. */
  t: number;
  cpu: number | null;
  mem: number | null;
  rx: number | null;
  tx: number | null;
}

export interface ResourcesSnapshot {
  platform: string;
  sampledAt: number;
  intervalMs: number;
  /** How far back the history reaches, so the client can size the sparkline axis. */
  historyWindowMs: number;
  cpu: CpuInfo | null;
  memory: MemoryInfo | null;
  disks: DisksInfo | null;
  network: NetworkInfo | null;
  processes: ProcessesInfo | null;
  host: HostInfo;
}

/** What the status bar needs: three numbers and the mount the disk figure is about. */
export interface ResourcesSummary {
  sampledAt: number;
  cpuPercent: number | null;
  memoryPercent: number | null;
  disk: { mount: string; percent: number } | null;
}
