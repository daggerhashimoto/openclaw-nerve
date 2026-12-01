import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostSection } from './HostSection';
import type { SystemResourcesState } from './systemResourcesStore';
import type { DiskMount, ResourcesSnapshot } from './types';

let state: SystemResourcesState;
let performanceMode = false;
const readerArgs: Array<[boolean, number]> = [];

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ performanceMode }),
}));

vi.mock('./systemResourcesStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./systemResourcesStore')>()),
  useSystemResources: (detail: boolean, intervalMs: number) => {
    readerArgs.push([detail, intervalMs]);
    return state;
  },
}));

const GIB = 1024 ** 3;

function mount(path: string, usedPercent: number, extra: Partial<DiskMount> = {}): DiskMount {
  return {
    mount: path, fsType: 'ext4', totalBytes: 100 * GIB, usedBytes: usedPercent * GIB, availableBytes: (100 - usedPercent) * GIB, usedPercent,
    inodesTotal: 1000, inodesUsed: 80, inodesPercent: 8, ...extra,
  };
}

function fullSnapshot(): ResourcesSnapshot {
  return {
    platform: 'linux', sampledAt: 1, intervalMs: 2000, historyWindowMs: 900_000,
    cpu: { percent: 23, perCore: [10, 36], cores: 2, model: 'Test CPU', load: [0.24, 0.23, 0.26], iowait: 0.4, steal: 0.1 },
    memory: {
      totalBytes: 16 * GIB, usedBytes: 4 * GIB, availableBytes: 12 * GIB, usedPercent: 25, cachedBytes: 3 * GIB, wiredBytes: null, compressedBytes: null,
      swap: { totalBytes: 8 * GIB, usedBytes: GIB, usedPercent: 12.5 },
      tmpfs: [mount('/tmp', 90, { fsType: 'tmpfs', inodesPercent: null })],
      oomKills: 2,
    },
    disks: { mounts: [mount('/', 48), mount('/boot', 96, { inodesPercent: 97 })], readBytesPerSec: 2048, writeBytesPerSec: 1024 },
    network: { interfaces: [{ name: 'ens3', rxBytesPerSec: 1024, txBytesPerSec: 2048 }] },
    processes: {
      nerve: { pid: 100, name: 'Nerve', cpuPercent: 2.5, memoryBytes: 120 * 1024 ** 2 },
      gateway: { pid: 200, name: 'OpenClaw gateway', cpuPercent: 8, memoryBytes: 300 * 1024 ** 2 },
      topCpu: [{ pid: 300, name: 'builder', cpuPercent: 150, memoryBytes: 50 * 1024 ** 2 }],
      topMemory: [{ pid: 301, name: 'browser', cpuPercent: 1, memoryBytes: GIB }],
    },
    host: { hostname: 'box', os: 'Ubuntu 26.04 LTS', kernel: 'Linux 7.0.0', uptimeSeconds: 90_000, nodeVersion: 'v22.1.0', temperatures: [{ label: 'cpu-thermal', celsius: 88 }] },
  };
}

function bare(): ResourcesSnapshot {
  return {
    platform: 'plan9', sampledAt: 1, intervalMs: 2000, historyWindowMs: 900_000,
    cpu: null, memory: null, disks: null, network: null, processes: null,
    host: { hostname: null, os: null, kernel: null, uptimeSeconds: null, nodeVersion: 'v22.1.0', temperatures: null },
  };
}

function setState(snapshot: ResourcesSnapshot | null, extra: Partial<SystemResourcesState> = {}) {
  state = { snapshot, summary: null, history: [], error: false, ...extra };
}

describe('HostSection', () => {
  beforeEach(() => {
    performanceMode = false;
    readerArgs.length = 0;
    setState(fullSnapshot());
  });

  it('reads the detail view while it is on screen', () => {
    render(<HostSection />);
    expect(readerArgs[0]).toEqual([true, 2000]);
  });

  it('reads at half the pace under performance mode', () => {
    performanceMode = true;
    render(<HostSection />);
    expect(readerArgs[0]).toEqual([true, 4000]);
  });

  it('shows every group with the numbers of the snapshot', () => {
    render(<HostSection />);
    expect(screen.getByRole('heading', { name: 'Host' })).toBeInTheDocument();
    for (const name of ['CPU', 'Memory', 'Disks', 'Network', 'Processes', 'System']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument();
    }
    const cpu = screen.getByRole('region', { name: 'CPU' });
    expect(within(cpu).getByText('23%')).toBeInTheDocument();
    expect(within(cpu).getByText('0.24 0.23 0.26', { normalizer: (t) => t.replace(/\s+/g, ' ') })).toBeInTheDocument();
    expect(within(cpu).getByText('2 cores · Test CPU')).toBeInTheDocument();
    expect(within(cpu).getByText('Waiting on disk (iowait)')).toBeInTheDocument();
    expect(within(cpu).getByText('Taken by the host (steal)')).toBeInTheDocument();
    expect(within(cpu).getByRole('img', { name: 'Per core: 10%, 36%' })).toBeInTheDocument();

    const memory = screen.getByRole('region', { name: 'Memory' });
    expect(within(memory).getByText('4.00 GiB of 16.0 GiB')).toBeInTheDocument();
    expect(within(memory).getByText('Buffers and cache')).toBeInTheDocument();
    expect(within(memory).getByText('/tmp (held in RAM)')).toBeInTheDocument();
    expect(within(memory).getByText('Out-of-memory kills since boot')).toBeInTheDocument();

    const disks = screen.getByRole('region', { name: 'Disks' });
    expect(within(disks).getByText('2.00 KiB/s')).toBeInTheDocument();

    const network = screen.getByRole('region', { name: 'Network' });
    expect(within(network).getByText('in 1.00 KiB/s · out 2.00 KiB/s')).toBeInTheDocument();

    const processes = screen.getByRole('region', { name: 'Processes' });
    expect(within(processes).getByText('Nerve')).toBeInTheDocument();
    expect(within(processes).getByText('OpenClaw gateway')).toBeInTheDocument();
    expect(within(processes).getByText('builder')).toBeInTheDocument();
    expect(within(processes).getByText('browser')).toBeInTheDocument();

    const system = screen.getByRole('region', { name: 'System' });
    expect(within(system).getByText('Ubuntu 26.04 LTS')).toBeInTheDocument();
    expect(within(system).getByText('1d 1h')).toBeInTheDocument();
  });

  it('says the state in words next to the colour, from 85% and 95%', () => {
    render(<HostSection />);
    const memory = screen.getByRole('region', { name: 'Memory' });
    // The tmpfs at 90% is high, not critical.
    expect(within(memory).getByText('90%')).toHaveTextContent('90%high');
    expect(within(memory).getByText('90%')).toHaveClass('text-operator-text');
    const disks = screen.getByRole('region', { name: 'Disks' });
    expect(within(disks).getByText('48%')).not.toHaveTextContent(/high|critical/);
    expect(within(disks).getByText('96%')).toHaveTextContent('96%critical');
    expect(within(disks).getByText('96%')).toHaveClass('text-destructive');
    // inodes nearly out
    expect(within(disks).getByText(/inodes 97%/)).toHaveTextContent('inodes 97% critical');
    // a hot sensor
    expect(within(screen.getByRole('region', { name: 'System' })).getByText('88 °C')).toHaveTextContent('88 °Chigh');
  });

  it('hides every field the host cannot provide, without an error', () => {
    const snapshot = fullSnapshot();
    snapshot.cpu = { percent: 5, perCore: null, cores: 1, model: null, load: null, iowait: null, steal: null };
    snapshot.memory = {
      ...snapshot.memory!, cachedBytes: null, swap: null, tmpfs: null, oomKills: null,
    };
    snapshot.disks = { mounts: [mount('/', 48, { inodesPercent: null, inodesTotal: null, inodesUsed: null })], readBytesPerSec: null, writeBytesPerSec: null };
    snapshot.network = null;
    snapshot.processes = null;
    snapshot.host = { ...snapshot.host, hostname: null, os: null, kernel: null, uptimeSeconds: null, temperatures: null };
    setState(snapshot);
    render(<HostSection />);

    const cpu = screen.getByRole('region', { name: 'CPU' });
    expect(within(cpu).queryByText(/Load average/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText(/iowait/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText(/steal/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText('Per core')).not.toBeInTheDocument();
    expect(within(cpu).getByText('1 core')).toBeInTheDocument();
    const memory = screen.getByRole('region', { name: 'Memory' });
    expect(within(memory).queryByText(/Swap/)).not.toBeInTheDocument();
    expect(within(memory).queryByText(/held in RAM/)).not.toBeInTheDocument();
    expect(within(memory).queryByText(/Out-of-memory/)).not.toBeInTheDocument();
    expect(within(memory).queryByText('Buffers and cache')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Disks' })).not.toHaveTextContent('inodes');
    expect(screen.queryByRole('region', { name: 'Network' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Processes' })).not.toBeInTheDocument();
    const system = screen.getByRole('region', { name: 'System' });
    expect(within(system).queryByText('Hostname')).not.toBeInTheDocument();
    expect(within(system).queryByText('Up for')).not.toBeInTheDocument();
    expect(within(system).getByText('Node')).toBeInTheDocument();
  });

  it('shows only Node when the platform gave nothing else', () => {
    setState(bare());
    render(<HostSection />);
    expect(screen.queryByRole('region', { name: 'CPU' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Memory' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Disks' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'System' })).toHaveTextContent('v22.1.0');
  });

  it('shows macOS swap as a size only, with no percentage to colour', () => {
    const snapshot = fullSnapshot();
    snapshot.memory = { ...snapshot.memory!, wiredBytes: 2 * GIB, compressedBytes: GIB, swap: { totalBytes: 5 * GIB, usedBytes: 4.4 * GIB, usedPercent: null } };
    setState(snapshot);
    render(<HostSection />);
    const memory = screen.getByRole('region', { name: 'Memory' });
    expect(within(memory).getByText('Swap used')).toBeInTheDocument();
    expect(within(memory).getByText('4.40 GiB')).toBeInTheDocument();
    expect(within(memory).getByText('Wired')).toBeInTheDocument();
    expect(within(memory).getByText('Compressed')).toBeInTheDocument();
    expect(within(memory).getByText('File cache')).toBeInTheDocument();
  });

  it('shows a plain note until the first numbers arrive, and when they cannot be read', () => {
    setState(null);
    const { rerender } = render(<HostSection />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading the host');
    expect(screen.queryByRole('region', { name: 'CPU' })).not.toBeInTheDocument();

    setState(null, { error: true });
    rerender(<HostSection />);
    expect(screen.getByRole('status')).toHaveTextContent('not available');
  });

  it('keeps the previous numbers and says so when a read fails', () => {
    setState(fullSnapshot(), { error: true });
    render(<HostSection />);
    expect(screen.getByRole('status')).toHaveTextContent('The last update failed. Showing the previous values.');
    expect(screen.getByRole('region', { name: 'CPU' })).toBeInTheDocument();
  });

  it('animates nothing: no transition on meters under performance mode', () => {
    performanceMode = true;
    const { container } = render(<HostSection />);
    expect(container.querySelector('[class*="transition-"]')).toBeNull();
  });

  it('scrolls itself into view when asked, again once its numbers have arrived', () => {
    const scrollIntoView = vi.fn();
    const original = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    try {
      setState(null);
      const { rerender } = render(<HostSection scrollRequest={1} />);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      setState(fullSnapshot());
      rerender(<HostSection scrollRequest={1} />);
      expect(scrollIntoView).toHaveBeenCalledTimes(2);

      rerender(<HostSection scrollRequest={2} />);
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
    } finally {
      if (original) Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', original);
      else delete (window.HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  it('does not scroll on its own', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    try {
      render(<HostSection />);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      delete (window.HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });
});
