import { RESOURCE_CRITICAL_THRESHOLD, RESOURCE_WARNING_THRESHOLD, TEMPERATURE_CRITICAL_C, TEMPERATURE_WARNING_C } from '@/lib/constants';
import type { DiskMount, ResourcesSnapshot, ResourcesSummary } from './types';

export type ResourceLevel = 'ok' | 'warning' | 'critical';

/**
 * Where a percent of CPU, memory or disk stands: the operator colour from 85, red from 95.
 * It judges the figure as shown (rounded), so a label that reads 85% never sits uncoloured.
 */
export function resourceLevel(percent: number | null | undefined): ResourceLevel {
  if (percent == null) return 'ok';
  percent = percent >= 10 ? Math.round(percent) : percent;
  if (percent >= RESOURCE_CRITICAL_THRESHOLD) return 'critical';
  if (percent >= RESOURCE_WARNING_THRESHOLD) return 'warning';
  return 'ok';
}

export function temperatureLevel(celsius: number): ResourceLevel {
  if (celsius >= TEMPERATURE_CRITICAL_C) return 'critical';
  if (celsius >= TEMPERATURE_WARNING_C) return 'warning';
  return 'ok';
}

/** The state in words, so colour is never the only signal. Empty while all is well. */
export function levelWord(level: ResourceLevel): string {
  return level === 'critical' ? 'critical' : level === 'warning' ? 'high' : '';
}

export function levelTextClass(level: ResourceLevel): string {
  return level === 'critical' ? 'text-red-text' : level === 'warning' ? 'text-operator-text' : 'text-foreground';
}

export function levelFillClass(level: ResourceLevel): string {
  return level === 'critical' ? 'bg-red' : level === 'warning' ? 'bg-operator' : 'bg-muted-foreground';
}

/** The same for a {@link Meter}: grey while there is nothing to say. */
export function levelMeterTone(level: ResourceLevel): 'red' | 'operator' | 'ran' {
  return level === 'critical' ? 'red' : level === 'warning' ? 'operator' : 'ran';
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;

/** Binary units, the way `free -h` and `df -h` print them: 4.0 GiB, 153 MiB, 512 B. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  // Three significant digits at most: 153 MiB, 15.3 MiB, 1.53 MiB.
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

export function formatRate(bytesPerSec: number | null | undefined): string {
  return bytesPerSec == null ? '' : `${formatBytes(bytesPerSec)}/s`;
}

/** A percent without decimals above 10, one decimal below, so a quiet host does not read 0%. */
export function formatPercent(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent)) return '';
  return percent >= 10 ? `${Math.round(percent)}%` : `${percent.toFixed(1)}%`;
}

/** `55d 5h`, `3h 20m`, `4m`. */
export function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** The mount the status bar's disk figure is about: the Data volume on a Mac, else the root. */
export function primaryMount(mounts: DiskMount[]): DiskMount | null {
  return mounts.find((m) => m.mount === '/System/Volumes/Data') ?? mounts.find((m) => m.mount === '/') ?? null;
}

export function summaryFromSnapshot(snapshot: ResourcesSnapshot): ResourcesSummary {
  const disk = primaryMount(snapshot.disks?.mounts ?? []);
  return {
    sampledAt: snapshot.sampledAt,
    cpuPercent: snapshot.cpu?.percent ?? null,
    memoryPercent: snapshot.memory?.usedPercent ?? null,
    disk: disk ? { mount: disk.mount, percent: disk.usedPercent } : null,
  };
}

/** The four vitals at the top of the Host tab; each is also the tab for its detail below. */
export type Vital = 'cpu' | 'memory' | 'disk' | 'network';

const LEVEL_RANK: Record<ResourceLevel, number> = { ok: 0, warning: 1, critical: 2 };

/** A reading inside a vital's detail that is in a worse state than the vital's own figure. */
export interface VitalFlag {
  level: ResourceLevel;
  /** What the reading is about: `/boot`, `/ inodes`, `swap`, `cpu-thermal`. It may truncate. */
  label: string;
  /** The value and its state, which always stay in sight: `96% critical`, `88 °C high`. */
  reading: string;
}

function headlineLevel(snapshot: ResourcesSnapshot, vital: Vital): ResourceLevel {
  if (vital === 'cpu') return resourceLevel(snapshot.cpu?.percent);
  if (vital === 'memory') return resourceLevel(snapshot.memory?.usedPercent);
  if (vital === 'disk') return resourceLevel(primaryMount(snapshot.disks?.mounts ?? [])?.usedPercent);
  return 'ok';
}

/**
 * The worst reading in a vital's detail beyond its own figure: temperatures for CPU, swap and RAM-backed
 * mounts for memory, the other mounts and every mount's inodes for disk. Only one worse than the figure
 * counts, so the cell can say what its figure does not.
 */
export function vitalFlag(snapshot: ResourcesSnapshot, vital: Vital): VitalFlag | null {
  const readings: VitalFlag[] = [];
  const percent = (what: string, value: number | null | undefined) => {
    const level = resourceLevel(value);
    if (level !== 'ok' && value != null) readings.push({ level, label: what, reading: `${formatPercent(value)} ${levelWord(level)}` });
  };
  if (vital === 'cpu') {
    for (const t of snapshot.host.temperatures ?? []) {
      const level = temperatureLevel(t.celsius);
      if (level !== 'ok') readings.push({ level, label: t.label, reading: `${Math.round(t.celsius)} °C ${levelWord(level)}` });
    }
  } else if (vital === 'memory' && snapshot.memory) {
    percent('swap', snapshot.memory.swap?.usedPercent);
    for (const m of snapshot.memory.tmpfs ?? []) percent(m.mount, m.usedPercent);
  } else if (vital === 'disk' && snapshot.disks) {
    const primary = primaryMount(snapshot.disks.mounts);
    for (const m of snapshot.disks.mounts) {
      if (m !== primary) percent(m.mount, m.usedPercent);
      percent(`${m.mount} inodes`, m.inodesPercent);
    }
  }
  const headline = LEVEL_RANK[headlineLevel(snapshot, vital)];
  let worst: VitalFlag | null = null;
  for (const r of readings) if (LEVEL_RANK[r.level] > (worst ? LEVEL_RANK[worst.level] : headline)) worst = r;
  return worst;
}

/** A vital's state: its own figure's, or a worse reading in its detail. */
export function vitalLevel(snapshot: ResourcesSnapshot, vital: Vital): ResourceLevel {
  return vitalFlag(snapshot, vital)?.level ?? headlineLevel(snapshot, vital);
}

/** The vitals the Host tab can show for this host, in grid order. */
export function availableVitals(snapshot: ResourcesSnapshot): Vital[] {
  const vitals: Vital[] = [];
  if (snapshot.cpu) vitals.push('cpu');
  if (snapshot.memory) vitals.push('memory');
  if (primaryMount(snapshot.disks?.mounts ?? [])) vitals.push('disk');
  if ((snapshot.network?.interfaces.length ?? 0) > 0) vitals.push('network');
  return vitals;
}

/**
 * The vital the Host tab opens on: of those it can show, the one in the worst state, so it leads with
 * what is wrong; the first shown (CPU on most hosts) while all is well; `null` when it can show none.
 */
export function worstVital(snapshot: ResourcesSnapshot): Vital | null {
  const vitals = availableVitals(snapshot);
  let worst: Vital | null = vitals[0] ?? null;
  for (const vital of vitals) {
    if (worst && LEVEL_RANK[vitalLevel(snapshot, vital)] > LEVEL_RANK[vitalLevel(snapshot, worst)]) worst = vital;
  }
  return worst;
}
