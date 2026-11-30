import { describe, expect, it } from 'vitest';
import { counterRate, cpuDelta, cpuTotal, dfPercent, percentOf, processCpuPercent } from './calc.js';
import type { CpuTimes } from './types.js';

function times(partial: Partial<CpuTimes>): CpuTimes {
  return { user: 0, nice: 0, system: 0, idle: 0, irq: 0, iowait: 0, softirq: 0, steal: 0, ...partial };
}

describe('cpuDelta', () => {
  it('computes busy, iowait and steal from the counters that moved', () => {
    const prev = times({ user: 1000, system: 500, idle: 8000, iowait: 400, steal: 100 });
    // 1000 ticks passed: 200 user, 100 system, 600 idle, 50 iowait, 50 steal.
    const cur = times({ user: 1200, system: 600, idle: 8600, iowait: 450, steal: 150 });
    const delta = cpuDelta(prev, cur)!;
    // busy = total - idle - iowait = 1000 - 600 - 50 = 350
    expect(delta.percent).toBeCloseTo(35, 5);
    expect(delta.iowait).toBeCloseTo(5, 5);
    expect(delta.steal).toBeCloseTo(5, 5);
  });

  it('reports no iowait or steal where the platform has none', () => {
    const prev = times({ user: 100, idle: 900, iowait: null, softirq: null, steal: null });
    const cur = times({ user: 150, idle: 950, iowait: null, softirq: null, steal: null });
    expect(cpuDelta(prev, cur)).toEqual({ percent: 50, iowait: null, steal: null });
  });

  it('is null when no time passed or a counter went backwards', () => {
    const t = times({ user: 100, idle: 900 });
    expect(cpuDelta(t, t)).toBeNull();
    expect(cpuDelta(t, times({ user: 100, idle: 800 }))).toBeNull();
    expect(cpuDelta(times({ iowait: 10, idle: 5 }), times({ iowait: 5, idle: 50 }))).toBeNull();
  });

  it('stays inside 0 to 100', () => {
    const prev = times({ idle: 100 });
    expect(cpuDelta(prev, times({ idle: 100, user: 10 }))!.percent).toBe(100);
    expect(cpuDelta(prev, times({ idle: 200 }))!.percent).toBe(0);
  });

  it('totals every counter', () => {
    expect(cpuTotal(times({ user: 1, nice: 2, system: 3, idle: 4, irq: 5, iowait: 6, softirq: 7, steal: 8 }))).toBe(36);
    expect(cpuTotal(times({ user: 1, iowait: null, softirq: null, steal: null }))).toBe(1);
  });
});

describe('counterRate', () => {
  it('divides by the time that really passed, not a nominal tick', () => {
    expect(counterRate(1000, 3000, 2000)).toBe(1000);
    expect(counterRate(1000, 3000, 4000)).toBe(500);
  });

  it('is null for a reset counter or no elapsed time', () => {
    expect(counterRate(5000, 100, 2000)).toBeNull();
    expect(counterRate(100, 200, 0)).toBeNull();
  });
});

describe('processCpuPercent', () => {
  it('is percent of one core, so a busy multithreaded process can pass 100', () => {
    expect(processCpuPercent(10, 11, 2000)).toBe(50);
    expect(processCpuPercent(10, 14, 2000)).toBe(200);
  });

  it('is null when the CPU time went backwards (a reused PID)', () => {
    expect(processCpuPercent(10, 5, 2000)).toBeNull();
  });
});

describe('percent helpers', () => {
  it('matches df: used over used plus available', () => {
    // The VPS root filesystem from df: 51156316160 used, 51742396416 available, shown as 50%.
    expect(Math.ceil(dfPercent(51156316160, 51742396416))).toBe(50);
  });

  it('treats an empty whole as zero', () => {
    expect(percentOf(5, 0)).toBe(0);
    expect(percentOf(50, 200)).toBe(25);
  });
});
