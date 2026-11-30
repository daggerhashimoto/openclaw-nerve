/**
 * The shapes `GET /api/system/resources` returns. A field the host cannot
 * provide is `null`, and the UI hides it.
 */

export interface DiskMount {
  mount: string;
  fsType: string | null;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  inodesTotal: number | null;
  inodesUsed: number | null;
  inodesPercent: number | null;
}

export interface SwapInfo {
  totalBytes: number;
  usedBytes: number;
  /** `null` on macOS, where swap grows on demand. */
  usedPercent: number | null;
}

export interface MemoryInfo {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  cachedBytes: number | null;
  wiredBytes: number | null;
  compressedBytes: number | null;
  swap: SwapInfo | null;
  tmpfs: DiskMount[] | null;
  oomKills: number | null;
}

export interface CpuInfo {
  percent: number | null;
  perCore: number[] | null;
  cores: number;
  model: string | null;
  load: [number, number, number] | null;
  iowait: number | null;
  steal: number | null;
}

export interface NetworkInterface {
  name: string;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
}

export interface DisksInfo {
  mounts: DiskMount[];
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  cpuPercent: number | null;
  memoryBytes: number;
}

export interface ProcessesInfo {
  nerve: ProcessInfo | null;
  gateway: ProcessInfo | null;
  topCpu: ProcessInfo[];
  topMemory: ProcessInfo[];
}

export interface Temperature {
  label: string;
  celsius: number;
}

export interface HostInfo {
  hostname: string | null;
  os: string | null;
  kernel: string | null;
  uptimeSeconds: number | null;
  nodeVersion: string;
  temperatures: Temperature[] | null;
}

export interface HistoryPoint {
  /** Epoch ms. */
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
  historyWindowMs: number;
  cpu: CpuInfo | null;
  memory: MemoryInfo | null;
  disks: DisksInfo | null;
  network: { interfaces: NetworkInterface[] } | null;
  processes: ProcessesInfo | null;
  host: HostInfo;
}

/** What the status bar needs. */
export interface ResourcesSummary {
  sampledAt: number;
  cpuPercent: number | null;
  memoryPercent: number | null;
  disk: { mount: string; percent: number } | null;
}
