import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSampler, primaryDisk, HISTORY_WINDOW_MS, IDLE_STOP_MS, type Sampler } from './sampler.js';
import type { Collector, MeteredReading, Wanted } from './collectors.js';
import type { CpuTimes, DiskMount, ProcSample } from './types.js';

function cpu(user: number, idle: number): CpuTimes {
  return { user, nice: 0, system: 0, idle, irq: 0, iowait: 0, softirq: 0, steal: 0 };
}

function disk(mount: string, usedPercent: number): DiskMount {
  return { mount, fsType: 'ext4', totalBytes: 100, usedBytes: usedPercent, availableBytes: 100 - usedPercent, usedPercent, inodesTotal: null, inodesUsed: null, inodesPercent: null };
}

/** A host whose counters move by fixed steps on every read. */
function fakeHost() {
  const state = {
    cpu: { user: 0, idle: 0, userStep: 50, idleStep: 50 },
    net: { rx: 100_000, tx: 50_000, rxStep: 1000, txStep: 500 },
    io: { read: 0, write: 0 },
    memoryPercent: 40,
    procs: [] as ProcSample[],
    mounts: [disk('/', 50)],
    failMetered: false,
    calls: { light: 0, metered: 0, io: 0, disks: 0, processes: 0, temps: 0 },
    wanted: [] as Wanted[],
  };
  const collector: Collector = {
    platform: 'test',
    meteredEveryMs: 2000,
    diskIoEveryMs: 2000,
    processesEveryMs: 2000,
    readStatic: async () => ({ hostname: 'h', os: 'Test OS', kernel: 'k', cpuModel: 'Test CPU', cores: 2 }),
    readLight: async () => {
      state.calls.light++;
      state.cpu.user += state.cpu.userStep;
      state.cpu.idle += state.cpu.idleStep;
      return {
        cpu: { total: cpu(state.cpu.user * 2, state.cpu.idle * 2), cores: [cpu(state.cpu.user, state.cpu.idle), cpu(state.cpu.user, state.cpu.idle)] },
        load: [1, 2, 3],
        uptimeSeconds: 1234,
      };
    },
    readMetered: async (wanted): Promise<MeteredReading> => {
      state.calls.metered++;
      state.wanted.push(wanted);
      if (state.failMetered) throw new Error('boom');
      state.net.rx += state.net.rxStep;
      state.net.tx += state.net.txStep;
      return {
        memory: { totalBytes: 100, usedBytes: state.memoryPercent, availableBytes: 100 - state.memoryPercent, usedPercent: state.memoryPercent, cachedBytes: null, wiredBytes: null, compressedBytes: null, swap: null, tmpfs: null, oomKills: null },
        net: [{ name: 'eth0', rxBytes: state.net.rx, txBytes: state.net.tx }, { name: 'idle0', rxBytes: 0, txBytes: 0 }],
      };
    },
    readDiskIo: async () => {
      state.calls.io++;
      state.io.read += 4000;
      state.io.write += 1000;
      return { readBytes: state.io.read, writeBytes: state.io.write };
    },
    readDisks: async () => { state.calls.disks++; return { mounts: state.mounts, ramMounts: [disk('/tmp', 10)] }; },
    readProcesses: async () => { state.calls.processes++; return state.procs; },
    readTemperatures: async () => { state.calls.temps++; return [{ label: 'cpu', celsius: 50 }]; },
  };
  return { state, collector };
}

describe('sampler', () => {
  let sampler: Sampler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    sampler?.stop();
    vi.useRealTimers();
  });

  /** A first reader on a cold sampler: it waits for the quick second tick. */
  async function firstRead(detail = false) {
    const pending = sampler.read({ detail });
    await vi.advanceTimersByTimeAsync(600);
    return pending;
  }

  it('gives a first reader real percentages, not nulls', async () => {
    const { collector } = fakeHost();
    sampler = createSampler({ collector });
    const { snapshot, summary } = await firstRead();
    expect(snapshot.cpu!.percent).toBe(50);
    expect(snapshot.cpu!.perCore).toEqual([50, 50]);
    expect(snapshot.cpu!.load).toEqual([1, 2, 3]);
    expect(snapshot.cpu!.model).toBe('Test CPU');
    expect(snapshot.host).toMatchObject({ hostname: 'h', os: 'Test OS', uptimeSeconds: 1234 });
    expect(summary.cpuPercent).toBe(50);
    expect(summary.memoryPercent).toBe(40);
  });

  it('computes rates from the time that really passed', async () => {
    const { collector } = fakeHost();
    sampler = createSampler({ collector });
    // The quick second tick comes 500 ms after the baseline: 1000 bytes in 0.5 s.
    const first = await firstRead(true);
    expect(first.snapshot.network!.interfaces).toHaveLength(1);
    expect(first.snapshot.network!.interfaces[0]).toMatchObject({ name: 'eth0', rxBytesPerSec: 2000, txBytesPerSec: 1000 });
    expect(first.snapshot.disks).toMatchObject({ readBytesPerSec: 8000, writeBytesPerSec: 2000 });
    // Then ticks are two seconds apart.
    await vi.advanceTimersByTimeAsync(2000);
    const later = await sampler.read({ detail: true });
    expect(later.snapshot.network!.interfaces[0]).toMatchObject({ rxBytesPerSec: 500, txBytesPerSec: 250 });
    expect(later.snapshot.disks).toMatchObject({ readBytesPerSec: 2000, writeBytesPerSec: 500 });
  });

  it('hides a counter that went backwards instead of reporting a spike', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    state.net.rxStep = -5000;
    await vi.advanceTimersByTimeAsync(2000);
    const { snapshot } = await sampler.read({ detail: false });
    expect(snapshot.network!.interfaces[0]!.rxBytesPerSec).toBeNull();
    expect(snapshot.network!.interfaces[0]!.txBytesPerSec).toBe(250);
  });

  it('serves every reader from one sample', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    const before = state.calls.light;
    const [a, b, c] = await Promise.all([sampler.read({ detail: false }), sampler.read({ detail: false }), sampler.read({ detail: true })]);
    expect(state.calls.light).toBe(before);
    expect(a.snapshot.sampledAt).toBe(b.snapshot.sampledAt);
    expect(b.snapshot.sampledAt).toBe(c.snapshot.sampledAt);
  });

  it('stops by itself when nobody reads, and starts over on the next read', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    expect(sampler.isRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(IDLE_STOP_MS + 5000);
    expect(sampler.isRunning()).toBe(false);
    const calls = state.calls.light;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.calls.light).toBe(calls);

    // The counters kept moving while it slept; the new run must not stretch one delta over the gap.
    state.cpu.user += 1_000_000;
    const again = await firstRead();
    expect(sampler.isRunning()).toBe(true);
    expect(again.snapshot.cpu!.percent).toBe(50);
  });

  it('keeps going while a reader keeps reading', async () => {
    const { collector } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      await sampler.read({ detail: false });
    }
    expect(sampler.isRunning()).toBe(true);
  });

  it('keeps about fifteen minutes of history, oldest dropped', async () => {
    const { collector } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    for (let i = 0; i < 700; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      if (i % 10 === 0) await sampler.read({ detail: false });
    }
    const { history } = await sampler.read({ detail: false });
    expect(history.length).toBe(HISTORY_WINDOW_MS / 2000);
    expect(history.every((p, i) => i === 0 || p.t > history[i - 1]!.t)).toBe(true);
    expect(history.at(-1)).toMatchObject({ cpu: 50, mem: 40 });
    expect(history.at(-1)!.rx).toBeCloseTo(500, 5);
  });

  it('does not hand back history from before a long stop, so the sparklines never span the gap', async () => {
    const { collector } = fakeHost();
    sampler = createSampler({ collector });
    const first = await firstRead();
    expect(first.history.length).toBeGreaterThan(0);
    const lastBefore = first.history.at(-1)!.t;

    sampler.stop();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    const pending = sampler.read({ detail: false });
    await vi.advanceTimersByTimeAsync(600);
    const { history } = await pending;

    expect(history.length).toBeGreaterThan(0);
    expect(history.every((p) => p.t > lastBefore)).toBe(true);
    expect(history.every((p) => p.t >= Date.now() - HISTORY_WINDOW_MS)).toBe(true);
  });

  it('survives a failing read and recovers', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead();
    state.failMetered = true;
    await vi.advanceTimersByTimeAsync(4000);
    const during = await sampler.read({ detail: false });
    expect(during.snapshot.memory!.usedPercent).toBe(40);
    state.failMetered = false;
    state.memoryPercent = 60;
    await vi.advanceTimersByTimeAsync(4000);
    expect((await sampler.read({ detail: false })).snapshot.memory!.usedPercent).toBe(60);
  });

  it('reports the status bar disk: the root, or the Data volume when there is one', async () => {
    expect(primaryDisk([disk('/boot', 90), disk('/', 40)])!.mount).toBe('/');
    expect(primaryDisk([disk('/', 74), disk('/System/Volumes/Data', 97)])!.mount).toBe('/System/Volumes/Data');
    expect(primaryDisk([disk('/boot', 90)])).toBeNull();

    const { collector, state } = fakeHost();
    state.mounts = [disk('/boot', 90), disk('/', 40)];
    sampler = createSampler({ collector });
    const { summary, snapshot } = await firstRead();
    expect(summary.disk).toEqual({ mount: '/', percent: 40 });
    expect(snapshot.disks!.mounts.map((m) => m.mount)).toEqual(['/boot', '/']);
    expect(snapshot.memory!.tmpfs).toEqual([disk('/tmp', 10)]);
  });

  it('asks a collector for the lean reading while only the status bar reads, and the full one for the detail view', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead(false);
    expect(state.wanted.every((w) => !w.detail)).toBe(true);
    expect(state.calls.io).toBe(0);

    await sampler.read({ detail: true });
    await vi.advanceTimersByTimeAsync(2500);
    expect(state.wanted.at(-1)).toEqual({ detail: true });
    expect(state.calls.io).toBeGreaterThan(0);
  });

  it('does not stretch a rate over the time the detail view was closed', async () => {
    const { collector, state } = fakeHost();
    sampler = createSampler({ collector });
    await firstRead(true);
    // Only the status bar reads for longer than the detail view lingers: disk I/O is not measured.
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      await sampler.read({ detail: false });
    }
    const ioBefore = state.calls.io;
    state.io.read += 50_000_000;
    await sampler.read({ detail: true });
    await vi.advanceTimersByTimeAsync(2500);
    const reopened = await sampler.read({ detail: true });
    expect(state.calls.io).toBeGreaterThan(ioBefore);
    // The first reading after reopening is a baseline, so no rate yet; never the 50 MB spread over the gap.
    expect(reopened.snapshot.disks!.readBytesPerSec).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await sampler.read({ detail: true })).snapshot.disks!.readBytesPerSec).toBe(2000);
  });

  describe('the detail view', () => {
    function procs(cpuSeconds: number): ProcSample[] {
      return [
        { pid: 4242, name: 'node', cpuSeconds: 1 + cpuSeconds * 0.1, rssBytes: 120 },
        { pid: 77, name: 'openclaw-gatewa', cpuSeconds: 5 + cpuSeconds * 0.5, rssBytes: 300 },
        { pid: 500, name: 'busy', cpuSeconds: 10 + cpuSeconds * 2, rssBytes: 50 },
        { pid: 501, name: 'idle', cpuSeconds: 3, rssBytes: 900 },
      ];
    }

    it('leaves the process table unread for a status bar reader', async () => {
      const { collector, state } = fakeHost();
      sampler = createSampler({ collector, pid: 4242 });
      const { snapshot } = await firstRead(false);
      expect(state.calls.processes).toBe(0);
      expect(snapshot.processes).toBeNull();
      expect(snapshot.host.temperatures).toBeNull();
    });

    it('reads processes, Nerve, the gateway and the tops while the detail view is open', async () => {
      const { collector, state } = fakeHost();
      let seconds = 0;
      state.procs = procs(seconds);
      const original = collector.readProcesses;
      collector.readProcesses = async () => { state.procs = procs(seconds); seconds += 1; return original(); };
      sampler = createSampler({ collector, pid: 4242 });
      const { snapshot } = await firstRead(true);
      const processes = snapshot.processes!;
      expect(processes.nerve).toMatchObject({ pid: 4242, name: 'Nerve', memoryBytes: 120 });
      expect(processes.gateway).toMatchObject({ pid: 77, name: 'OpenClaw gateway', memoryBytes: 300 });
      // One second of CPU time passed per sample, over the 0.5 s between the first two: 0.1 s, 0.5 s and 2 s of CPU per second.
      expect(processes.nerve!.cpuPercent).toBeCloseTo(20, 5);
      expect(processes.topCpu.map((p) => p.name)).toEqual(['busy', 'OpenClaw gateway', 'Nerve']);
      expect(processes.topCpu[0]!.cpuPercent).toBeCloseTo(400, 5);
      expect(processes.topMemory.map((p) => p.name)).toEqual(['idle', 'OpenClaw gateway', 'Nerve', 'busy']);
      expect(snapshot.host.temperatures).toEqual([{ label: 'cpu', celsius: 50 }]);
      // Nothing else about a process leaves the host.
      expect(Object.keys(processes.nerve!).sort()).toEqual(['cpuPercent', 'memoryBytes', 'name', 'pid']);
    });

    it('takes a baseline at once when the detail view opens on a running sampler', async () => {
      const { collector, state } = fakeHost();
      state.procs = procs(0);
      sampler = createSampler({ collector, pid: 4242 });
      await firstRead(false);
      expect(state.calls.processes).toBe(0);
      const opened = await sampler.read({ detail: true });
      expect(state.calls.processes).toBe(1);
      expect(opened.snapshot.processes!.topMemory[0]!.name).toBe('idle');
      expect(opened.snapshot.processes!.nerve!.cpuPercent).toBeNull();
      // The next tick brings the first CPU percentages.
      await vi.advanceTimersByTimeAsync(2000);
      state.procs = procs(4);
      await vi.advanceTimersByTimeAsync(2000);
      const next = await sampler.read({ detail: true });
      expect(next.snapshot.processes!.nerve!.cpuPercent).not.toBeNull();
    });

    it('stops reading processes once no detail reader remains', async () => {
      const { collector, state } = fakeHost();
      state.procs = procs(0);
      sampler = createSampler({ collector, pid: 4242 });
      await firstRead(true);
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(5000);
        await sampler.read({ detail: false });
      }
      const calls = state.calls.processes;
      await vi.advanceTimersByTimeAsync(20_000);
      await sampler.read({ detail: false });
      expect(state.calls.processes).toBe(calls);
      expect((await sampler.read({ detail: false })).snapshot.processes).toBeNull();
    });

    it('finds a gateway whose process name says nothing by the port it listens on, and labels it everywhere', async () => {
      const { collector, state } = fakeHost();
      // On some hosts every Node process is called MainThread (the collector turns that into node).
      state.procs = [
        { pid: 4242, name: 'node', cpuSeconds: 1, rssBytes: 120 },
        { pid: 1745, name: 'node', cpuSeconds: 5, rssBytes: 300 },
        { pid: 9000, name: 'node', cpuSeconds: 2, rssBytes: 100 },
      ];
      const find = vi.fn(async () => 1745);
      sampler = createSampler({ collector, pid: 4242, gatewayLocator: { find } });
      const { snapshot } = await firstRead(true);
      expect(snapshot.processes!.gateway).toMatchObject({ pid: 1745, name: 'OpenClaw gateway', memoryBytes: 300 });
      expect(snapshot.processes!.nerve).toMatchObject({ pid: 4242, name: 'Nerve' });
      // Known processes keep their labels in the top lists; other programs keep their own name.
      expect(snapshot.processes!.topMemory.map((p) => p.name)).toEqual(['OpenClaw gateway', 'Nerve', 'node']);
      expect(find).toHaveBeenCalledWith([
        { pid: 4242, name: 'node' }, { pid: 1745, name: 'node' }, { pid: 9000, name: 'node' },
      ]);
    });

    it('does not ask the locator when the process name already gives the gateway away', async () => {
      const { collector, state } = fakeHost();
      state.procs = procs(0);
      const find = vi.fn(async () => 500);
      sampler = createSampler({ collector, pid: 4242, gatewayLocator: { find } });
      const { snapshot } = await firstRead(true);
      expect(snapshot.processes!.gateway!.pid).toBe(77);
      expect(find).not.toHaveBeenCalled();
    });

    it('shows no gateway when the locator finds none, finds one that is not in the table, or fails', async () => {
      for (const find of [async () => null, async () => 31337, async () => { throw new Error('boom'); }]) {
        const { collector, state } = fakeHost();
        state.procs = procs(0).filter((p) => p.pid !== 77);
        sampler = createSampler({ collector, pid: 4242, gatewayLocator: { find } });
        const { snapshot } = await firstRead(true);
        expect(snapshot.processes!.gateway).toBeNull();
        expect(snapshot.processes!.nerve).not.toBeNull();
        sampler.stop();
      }
    });

    it('hides the gateway when it does not run on this host', async () => {
      const { collector, state } = fakeHost();
      state.procs = procs(0).filter((p) => p.pid !== 77);
      sampler = createSampler({ collector, pid: 4242 });
      const { snapshot } = await firstRead(true);
      expect(snapshot.processes!.gateway).toBeNull();
    });
  });
});
