import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostTab } from './HostTab';
import { availableVitals, vitalFlag, vitalLevel, worstVital } from './format';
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

/** The full snapshot with every reading at rest: no full mount, no hot sensor. */
function calm(): ResourcesSnapshot {
  const snapshot = fullSnapshot();
  snapshot.memory = { ...snapshot.memory!, tmpfs: [mount('/tmp', 40, { fsType: 'tmpfs', inodesPercent: null })] };
  snapshot.disks = { ...snapshot.disks!, mounts: [mount('/', 48), mount('/boot', 30)] };
  snapshot.host = { ...snapshot.host, temperatures: [{ label: 'cpu-thermal', celsius: 55 }] };
  return snapshot;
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

const panel = () => screen.getByRole('tabpanel');
const vital = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) });

describe('HostTab', () => {
  beforeEach(() => {
    performanceMode = false;
    readerArgs.length = 0;
    setState(fullSnapshot());
  });

  it('reads the detail view while it is on screen, at half the pace under performance mode', () => {
    const { unmount } = render(<HostTab />);
    expect(readerArgs[0]).toEqual([true, 2000]);
    unmount();
    performanceMode = true;
    render(<HostTab />);
    expect(readerArgs.at(-1)).toEqual([true, 4000]);
  });

  it('says which machine it is: hostname and OS with uptime at the top, kernel and Node at the foot', () => {
    render(<HostTab />);
    expect(screen.getByRole('heading', { name: 'box' })).toBeInTheDocument();
    expect(screen.getByText('Ubuntu 26.04 LTS · up 1d 1h')).toBeInTheDocument();
    expect(screen.getByText(/Linux 7\.0\.0 · Node v22\.1\.0/)).toBeInTheDocument();
  });

  it('shows the four vitals as tabs, each with its figure and one fact', () => {
    setState(calm());
    render(<HostTab />);
    expect(screen.getByRole('tablist', { name: 'Host resources' })).toBeInTheDocument();
    expect(vital('CPU')).toHaveTextContent('23%');
    expect(vital('CPU')).toHaveTextContent('2 cores · load 0.24');
    expect(vital('Memory')).toHaveTextContent('25%');
    expect(vital('Memory')).toHaveTextContent('4.00 GiB of 16.0 GiB');
    // The disk vital is the root mount, the status bar's disk.
    expect(vital('Disk')).toHaveTextContent('48%');
    expect(vital('Disk')).toHaveTextContent('52.0 GiB free of 100 GiB');
    expect(vital('Network')).toHaveTextContent('1.00KiB/s in');
    expect(vital('Network')).toHaveTextContent('out 2.00 KiB/s');
  });

  it('opens on CPU while all is well', () => {
    setState(calm());
    render(<HostTab />);
    expect(vital('CPU')).toHaveAttribute('aria-selected', 'true');
    expect(panel()).toHaveAttribute('aria-labelledby', 'host-vital-cpu');
  });

  it('opens on the vital in the worst state, critical before high', () => {
    const snapshot = calm();
    snapshot.memory = { ...snapshot.memory!, usedPercent: 90 };
    expect(worstVital(snapshot)).toBe('memory');
    snapshot.disks = { ...snapshot.disks!, mounts: [mount('/', 97)] };
    expect(worstVital(snapshot)).toBe('disk');
    setState(snapshot);
    render(<HostTab />);
    expect(vital('Disk')).toHaveAttribute('aria-selected', 'true');
    expect(vital('Disk')).toHaveTextContent('97%critical');
  });

  it('keeps the operator on the vital they are reading when the states change', () => {
    const { rerender } = render(<HostTab />);
    fireEvent.click(vital('Network'));
    const worse = fullSnapshot();
    worse.disks = { ...worse.disks!, mounts: [mount('/', 99)] };
    setState(worse);
    rerender(<HostTab />);
    expect(vital('Network')).toHaveAttribute('aria-selected', 'true');
  });

  it('counts a worse reading inside a vital, and says it on the cell without opening it', () => {
    // The default host: /boot at 96%, its inodes at 97%, /tmp at 90%, a sensor at 88 °C, all behind calm headline figures.
    const snapshot = fullSnapshot();
    expect(vitalFlag(snapshot, 'disk')).toEqual({ level: 'critical', label: '/boot', reading: '96% critical' });
    expect(vitalFlag(snapshot, 'memory')).toEqual({ level: 'warning', label: '/tmp', reading: '90% high' });
    expect(vitalFlag(snapshot, 'cpu')).toEqual({ level: 'warning', label: 'cpu-thermal', reading: '88 °C high' });
    expect(vitalLevel(snapshot, 'disk')).toBe('critical');
    expect(worstVital(snapshot)).toBe('disk');

    render(<HostTab />);
    expect(vital('Disk')).toHaveAttribute('aria-selected', 'true');
    expect(within(vital('Disk')).getByText('96% critical').parentElement).toHaveClass('text-destructive');
    expect(within(vital('Disk')).getByText('/boot')).toHaveClass('truncate');
    // The value and its word never truncate, however long the mount path.
    expect(within(vital('Disk')).getByText('96% critical')).toHaveClass('shrink-0');
    expect(within(vital('Memory')).getByText('90% high').parentElement).toHaveClass('text-operator-text');
    expect(within(vital('CPU')).getByText('88 °C high')).toBeInTheDocument();
    expect(vital('CPU')).not.toHaveTextContent('2 cores');
  });

  it('flags inodes running out on the main mount too, and nothing the figure already says', () => {
    const snapshot = calm();
    snapshot.disks = { ...snapshot.disks!, mounts: [mount('/', 50, { inodesPercent: 99 })] };
    expect(vitalFlag(snapshot, 'disk')).toEqual({ level: 'critical', label: '/ inodes', reading: '99% critical' });
    // The figure is already critical: a high /boot adds nothing.
    snapshot.disks = { ...snapshot.disks!, mounts: [mount('/', 97), mount('/boot', 90)] };
    expect(vitalFlag(snapshot, 'disk')).toBeNull();
    expect(vitalLevel(snapshot, 'disk')).toBe('critical');
  });

  it('opens only on a vital it can show', () => {
    const noCpu = calm();
    noCpu.cpu = null;
    expect(availableVitals(noCpu)).toEqual(['memory', 'disk', 'network']);
    expect(worstVital(noCpu)).toBe('memory');
    // Mounts but no root: the full one cannot be the opening vital, since there is no Disk cell.
    const noRoot = calm();
    noRoot.disks = { ...noRoot.disks!, mounts: [mount('/data', 99)] };
    expect(availableVitals(noRoot)).not.toContain('disk');
    expect(worstVital(noRoot)).toBe('cpu');
    expect(worstVital(bare())).toBeNull();
  });

  it('hands over to a shown vital when the selected one loses its readings', () => {
    setState(calm());
    const { rerender } = render(<HostTab />);
    fireEvent.click(vital('Network'));
    const quiet = calm();
    quiet.network = { interfaces: [] };
    setState(quiet);
    rerender(<HostTab />);
    expect(screen.queryByRole('tab', { name: /^Network/ })).not.toBeInTheDocument();
    expect(vital('CPU')).toHaveAttribute('aria-selected', 'true');
    expect(vital('CPU')).toHaveAttribute('tabindex', '0');
    expect(panel()).toHaveAttribute('aria-labelledby', 'host-vital-cpu');
  });

  it('chooses its opening vital from this visit, not from the reading the last visit left', () => {
    // The last visit left a full disk; this visit's first reading is calm with memory high.
    const old = fullSnapshot();
    setState(old);
    const { rerender } = render(<HostTab />);
    setState(null);
    rerender(<HostTab />);
    const fresh = calm();
    fresh.memory = { ...fresh.memory!, usedPercent: 90 };
    setState(fresh);
    rerender(<HostTab />);
    // Later readings no longer move it.
    const later = fullSnapshot();
    setState(later);
    rerender(<HostTab />);
    expect(vital('Memory')).toHaveAttribute('aria-selected', 'true');
  });

  it('puts the detail in the Tab order, since nothing inside it takes focus', () => {
    render(<HostTab />);
    expect(panel()).toHaveAttribute('tabindex', '0');
  });

  it('moves between vitals with the arrow keys by cell and by row, Home and End', () => {
    setState(calm());
    render(<HostTab />);
    fireEvent.keyDown(vital('CPU'), { key: 'ArrowDown' });
    expect(vital('Disk')).toHaveFocus();
    fireEvent.keyDown(vital('Disk'), { key: 'ArrowDown' });
    expect(vital('Disk')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(vital('Disk'), { key: 'ArrowUp' });
    expect(vital('CPU')).toHaveFocus();
    fireEvent.keyDown(vital('CPU'), { key: 'ArrowRight' });
    expect(vital('Memory')).toHaveAttribute('aria-selected', 'true');
    expect(vital('Memory')).toHaveFocus();
    fireEvent.keyDown(vital('Memory'), { key: 'End' });
    expect(vital('Network')).toHaveFocus();
    fireEvent.keyDown(vital('Network'), { key: 'ArrowRight' });
    expect(vital('CPU')).toHaveFocus();
    fireEvent.keyDown(vital('CPU'), { key: 'ArrowLeft' });
    expect(vital('Network')).toHaveAttribute('aria-selected', 'true');
    expect(vital('CPU')).toHaveAttribute('tabindex', '-1');
  });

  it('CPU: per core, load, processor, iowait, steal, temperatures, then Nerve, the gateway and the busiest', () => {
    render(<HostTab />);
    fireEvent.click(vital('CPU'));
    const cpu = panel();
    expect(within(cpu).getByRole('img', { name: 'Per core: 10%, 36%' })).toBeInTheDocument();
    expect(within(cpu).getByText('0.24 0.23 0.26', { normalizer: (t) => t.replace(/\s+/g, ' ') })).toBeInTheDocument();
    expect(within(cpu).getByText('Test CPU')).toBeInTheDocument();
    expect(within(cpu).getByText('Waiting on disk (iowait)')).toBeInTheDocument();
    expect(within(cpu).getByText('Taken by the host (steal)')).toBeInTheDocument();
    expect(within(cpu).getByText('88 °C')).toHaveTextContent('88 °Chigh');
    const processes = within(cpu).getByRole('region', { name: 'Processes by CPU' });
    const names = within(processes).getAllByText(/^(Nerve|OpenClaw gateway|builder|browser)$/).map((el) => el.textContent);
    expect(names).toEqual(['Nerve', 'OpenClaw gateway', 'builder']);
  });

  it('says nothing else is busy when only Nerve and the gateway use the CPU', () => {
    const snapshot = fullSnapshot();
    snapshot.processes = { ...snapshot.processes!, topCpu: [snapshot.processes!.nerve!] };
    setState(snapshot);
    render(<HostTab />);
    fireEvent.click(vital('CPU'));
    expect(within(panel()).getByText('Nothing else is busy.')).toBeInTheDocument();
    expect(within(panel()).getAllByText('Nerve')).toHaveLength(1);
  });

  it('does not list Nerve or the gateway twice when they are among the busiest', () => {
    const snapshot = fullSnapshot();
    snapshot.processes = { ...snapshot.processes!, topCpu: [snapshot.processes!.gateway!, ...snapshot.processes!.topCpu] };
    setState(snapshot);
    render(<HostTab />);
    fireEvent.click(vital('CPU'));
    expect(within(panel()).getAllByText('OpenClaw gateway')).toHaveLength(1);
  });

  it('Memory: the breakdown, RAM-backed mounts with their state in words, then the largest processes', () => {
    render(<HostTab />);
    fireEvent.click(vital('Memory'));
    const memory = panel();
    expect(within(memory).getByText('Buffers and cache')).toBeInTheDocument();
    expect(within(memory).getByText('Out-of-memory kills since boot')).toBeInTheDocument();
    expect(within(memory).getByRole('heading', { name: 'Held in RAM' })).toBeInTheDocument();
    expect(within(memory).getByText('/tmp')).toBeInTheDocument();
    expect(within(memory).getByText('90.0 GiB of 100 GiB')).toBeInTheDocument();
    // The tmpfs at 90% is high, not critical.
    expect(within(memory).getByText('90%')).toHaveTextContent('90%high');
    expect(within(memory).getByText('90%')).toHaveClass('text-operator-text');
    const processes = within(memory).getByRole('region', { name: 'Processes by memory' });
    expect(within(processes).getByText('browser')).toBeInTheDocument();
    expect(within(processes).queryByText('builder')).not.toBeInTheDocument();
  });

  it('Disk: every mount with its state in words, inodes, and the read and write rates', () => {
    render(<HostTab />);
    fireEvent.click(vital('Disk'));
    const disks = panel();
    expect(within(disks).getByText('48%')).not.toHaveTextContent(/high|critical/);
    expect(within(disks).getByText('96%')).toHaveTextContent('96%critical');
    expect(within(disks).getByText('96%')).toHaveClass('text-destructive');
    expect(within(disks).getByText(/inodes 97%/)).toHaveTextContent('inodes 97% critical');
    expect(within(disks).getByText('2.00 KiB/s')).toBeInTheDocument();
    expect(within(disks).getByText('1.00 KiB/s')).toBeInTheDocument();
  });

  it('Network: each interface in and out', () => {
    render(<HostTab />);
    fireEvent.click(vital('Network'));
    expect(within(panel()).getByText('ens3')).toBeInTheDocument();
    expect(within(panel()).getByText('2.00 KiB/s')).toBeInTheDocument();
  });

  it('hides every field the host cannot provide, without an error', () => {
    const snapshot = fullSnapshot();
    snapshot.cpu = { percent: 5, perCore: null, cores: 1, model: null, load: null, iowait: null, steal: null };
    snapshot.memory = { ...snapshot.memory!, cachedBytes: null, swap: null, tmpfs: null, oomKills: null };
    snapshot.network = null;
    snapshot.processes = null;
    snapshot.host = { ...snapshot.host, hostname: null, os: null, kernel: null, uptimeSeconds: null, temperatures: null };
    setState(snapshot);
    render(<HostTab />);

    expect(screen.getByRole('heading', { name: 'This machine' })).toBeInTheDocument();
    fireEvent.click(vital('CPU'));
    expect(screen.queryByRole('tab', { name: /^Network/ })).not.toBeInTheDocument();
    expect(vital('CPU')).toHaveTextContent('1 core');
    const cpu = panel();
    expect(within(cpu).queryByText(/Load average/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText(/iowait/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText(/steal/)).not.toBeInTheDocument();
    expect(within(cpu).queryByText('Per core')).not.toBeInTheDocument();
    expect(within(cpu).queryByText('Processor')).not.toBeInTheDocument();
    expect(within(cpu).queryByRole('region')).not.toBeInTheDocument();

    fireEvent.click(vital('Memory'));
    const memory = panel();
    expect(within(memory).queryByText(/Swap/)).not.toBeInTheDocument();
    expect(within(memory).queryByText('Held in RAM')).not.toBeInTheDocument();
    expect(within(memory).queryByText(/Out-of-memory/)).not.toBeInTheDocument();
    expect(within(memory).queryByText('Buffers and cache')).not.toBeInTheDocument();
  });

  it('shows the header and Node alone when the platform gave nothing else', () => {
    setState(bare());
    render(<HostTab />);
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.getByText(/Node v22\.1\.0/)).toBeInTheDocument();
  });

  it('shows macOS swap as a size only, with no percentage to colour', () => {
    const snapshot = fullSnapshot();
    snapshot.memory = { ...snapshot.memory!, wiredBytes: 2 * GIB, compressedBytes: GIB, swap: { totalBytes: 5 * GIB, usedBytes: 4.4 * GIB, usedPercent: null } };
    setState(snapshot);
    render(<HostTab />);
    fireEvent.click(vital('Memory'));
    const memory = panel();
    expect(within(memory).getByText('Swap used')).toBeInTheDocument();
    expect(within(memory).getByText('4.40 GiB')).toBeInTheDocument();
    expect(within(memory).getByText('Wired')).toBeInTheDocument();
    expect(within(memory).getByText('Compressed')).toBeInTheDocument();
    expect(within(memory).getByText('File cache')).toBeInTheDocument();
  });

  it('shows a plain note until the first numbers arrive, and when they cannot be read', () => {
    setState(null);
    const { rerender } = render(<HostTab />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading the host');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

    setState(null, { error: true });
    rerender(<HostTab />);
    expect(screen.getByRole('status')).toHaveTextContent('not available');
  });

  it('keeps the previous numbers and says in words when a read failed', () => {
    setState(fullSnapshot(), { error: true });
    render(<HostTab />);
    expect(screen.getByRole('status')).toHaveTextContent(/^Update failedshowing /);
    expect(vital('CPU')).toBeInTheDocument();
  });

  it('animates nothing under performance mode', () => {
    performanceMode = true;
    const { container } = render(<HostTab />);
    fireEvent.click(vital('Disk'));
    expect(container.querySelector('[class*="transition-"]')).toBeNull();
  });

  it('disambiguates duplicate thermal zone and mount labels without React key warnings', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const snapshot = fullSnapshot();
      snapshot.host = {
        ...snapshot.host,
        temperatures: [
          { label: 'acpitz', celsius: 45 },
          { label: 'acpitz', celsius: 52 },
        ],
      };
      snapshot.memory = {
        ...snapshot.memory!,
        tmpfs: [
          mount('/run', 20, { fsType: 'tmpfs', inodesPercent: null }),
          mount('/run', 35, { fsType: 'tmpfs', inodesPercent: null }),
        ],
      };
      snapshot.disks = {
        ...snapshot.disks!,
        mounts: [
          mount('/', 48),
          mount('/data', 55),
          mount('/data', 60),
        ],
      };
      setState(snapshot);

      render(<HostTab />);
      fireEvent.click(vital('CPU'));
      fireEvent.click(vital('Memory'));
      fireEvent.click(vital('Disk'));

      const keyWarnings = errorSpy.mock.calls.filter((args) =>
        String(args[0]).includes('same key'),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('omits the stale timestamp when sampledAt is 0', () => {
    const snapshot = fullSnapshot();
    snapshot.sampledAt = 0;
    setState(snapshot, { error: true });
    render(<HostTab />);
    expect(screen.getByRole('status')).toHaveTextContent('Update failed');
    expect(screen.getByRole('status')).not.toHaveTextContent('showing');
  });
});
