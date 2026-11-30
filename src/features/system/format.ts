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
  return level === 'critical' ? 'text-destructive' : level === 'warning' ? 'text-operator-text' : 'text-foreground';
}

export function levelFillClass(level: ResourceLevel): string {
  return level === 'critical' ? 'bg-destructive' : level === 'warning' ? 'bg-operator' : 'bg-muted-foreground';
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
