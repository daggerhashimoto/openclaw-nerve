import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useSettings } from '@/contexts/SettingsContext';
import {
  formatBytes, formatPercent, formatRate, formatUptime, levelFillClass, levelTextClass, levelWord, primaryMount, resourceLevel,
  temperatureLevel, availableVitals, vitalFlag, worstVital, type ResourceLevel, type Vital,
} from './format';
import { HOST_POLL_MS, PERFORMANCE_POLL_FACTOR, useSystemResources } from './systemResourcesStore';
import { Sparkline } from './Sparkline';
import { spanLabel, type SparkPoint } from './sparklinePath';
import type { CpuInfo, DiskMount, HistoryPoint, MemoryInfo, ProcessInfo, ResourcesSnapshot } from './types';

const VITAL_LABEL: Record<Vital, string> = { cpu: 'CPU', memory: 'Memory', disk: 'Disk', network: 'Network' };

function diskOf(snapshot: ResourcesSnapshot): DiskMount | null {
  return primaryMount(snapshot.disks?.mounts ?? []);
}

function toSpark(history: HistoryPoint[], key: 'cpu' | 'mem' | 'rx' | 'tx'): SparkPoint[] {
  return history.map((p) => ({ t: p.t, v: p[key] }));
}

/** `8.29 KiB/s` as its number and its unit, so the unit can sit smaller beside the figure. */
function splitRate(bytesPerSec: number | null): { value: string; unit: string } | null {
  if (bytesPerSec === null) return null;
  const [value, unit] = formatBytes(bytesPerSec).split(' ');
  return { value: value ?? '0', unit: `${unit ?? 'B'}/s` };
}

/* ── Small parts ─────────────────────────────────────────────────────────── */

/** A reading with its state in words beside it, so colour is never the only signal. */
function Reading({ percent, level = resourceLevel(percent) }: { percent: number | null | undefined; level?: ResourceLevel }) {
  const text = formatPercent(percent);
  if (!text) return <span className="text-muted-foreground">-</span>;
  const word = levelWord(level);
  return (
    <span className={`font-mono tabular ${levelTextClass(level)}`}>
      {text}
      {word && <span className="ml-1.5 font-sans">{word}</span>}
    </span>
  );
}

function Stat({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-[var(--row-unit)] items-center justify-between gap-3 text-[0.8rem]" title={title}>
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right font-mono tabular text-foreground">{children}</span>
    </div>
  );
}

/** A thin track like the context meter's, neutral until the operator colour at 85% and red at 95%. */
function Meter({ percent, motion }: { percent: number; motion: boolean }) {
  return (
    <div className="h-[2px] w-full overflow-hidden rounded-[1px] bg-border" aria-hidden="true">
      <div
        className={`h-full ${levelFillClass(resourceLevel(percent))} ${motion ? 'transition-[width,background-color] duration-[120ms] motion-reduce:transition-none' : ''}`}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
  );
}

function MeterRow({ label, percent, detail, motion }: { label: string; percent: number | null; detail: ReactNode; motion: boolean }) {
  return (
    <div className="py-1.5 text-[0.8rem]">
      <div className="flex min-h-[calc(var(--row-unit)-0.5rem)] items-center justify-between gap-3">
        <span className="min-w-0 truncate text-foreground">{label}</span>
        <Reading percent={percent} />
      </div>
      {percent !== null && <Meter percent={percent} motion={motion} />}
      <div className="mt-1 text-muted-foreground">{detail}</div>
    </div>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h4 className="flex min-h-[var(--row-unit)] items-end pb-1 text-[0.8rem] font-semibold text-foreground">{children}</h4>;
}

/* ── The vitals ──────────────────────────────────────────────────────────── */

interface VitalCellProps {
  vital: Vital;
  selected: boolean;
  figure: ReactNode;
  graph: ReactNode;
  detail: string;
  snapshot: ResourcesSnapshot;
  motion: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}

function VitalCell({ vital, selected, figure, graph, detail, snapshot, motion, onSelect, onKeyDown, buttonRef }: VitalCellProps) {
  // A worse reading in the detail (a full /boot, a hot sensor) takes the fact line, so it is seen without opening the cell.
  const flag = vitalFlag(snapshot, vital);
  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={`host-vital-${vital}`}
      aria-selected={selected}
      aria-controls="host-vital-panel"
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      data-selected={selected}
      className={`flex min-w-0 flex-col gap-1.5 px-3 pb-2.5 pt-2 text-left ${motion ? 'transition-colors duration-[120ms] motion-reduce:transition-none' : ''} focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
        selected ? 'bg-raised shadow-[inset_0_-2px_0_var(--color-foreground)]' : 'hover:bg-raised'
      }`}
    >
      <span className={`text-[0.8rem] ${selected ? 'text-foreground' : 'text-muted-foreground'}`}>{VITAL_LABEL[vital]}</span>
      <span className="flex min-h-[1.6rem] items-baseline gap-1.5 whitespace-nowrap">{figure}</span>
      <span className="flex h-8 w-full items-end">{graph}</span>
      {flag
        ? (
          <span className={`flex min-w-0 gap-1 text-[0.8rem] ${levelTextClass(flag.level)}`}>
            <span className="min-w-0 truncate" title={flag.label}>{flag.label}</span>
            <span className="shrink-0 whitespace-nowrap">{flag.reading}</span>
          </span>
        )
        : <span className="min-w-0 truncate text-[0.8rem] text-muted-foreground">{detail}</span>}
    </button>
  );
}

/** A percent as the cell's figure: large, in the level's colour, the state word beside it. */
function PercentFigure({ percent }: { percent: number | null | undefined }) {
  const text = formatPercent(percent);
  if (!text) return <span className="text-[1.2rem] text-muted-foreground">-</span>;
  const level = resourceLevel(percent);
  const word = levelWord(level);
  return (
    <>
      <span className={`font-mono tabular text-[1.2rem] leading-none ${levelTextClass(level)}`}>{text}</span>
      {word && <span className={`text-[0.8rem] ${levelTextClass(level)}`}>{word}</span>}
    </>
  );
}

interface VitalsProps {
  snapshot: ResourcesSnapshot;
  history: HistoryPoint[];
  selected: Vital;
  onSelect: (vital: Vital) => void;
  motion: boolean;
}

function Vitals({ snapshot, history, selected, onSelect, motion }: VitalsProps) {
  const buttons = useRef<Partial<Record<Vital, HTMLButtonElement | null>>>({});
  const windowMs = snapshot.historyWindowMs;
  const gapMs = snapshot.intervalMs * 4;
  const { cpu, memory, network } = snapshot;
  const disk = diskOf(snapshot);
  const rx = network ? network.interfaces.reduce<number | null>((sum, i) => (i.rxBytesPerSec === null ? sum : (sum ?? 0) + i.rxBytesPerSec), null) : null;
  const tx = network ? network.interfaces.reduce<number | null>((sum, i) => (i.txBytesPerSec === null ? sum : (sum ?? 0) + i.txBytesPerSec), null) : null;
  const rxParts = splitRate(rx);

  const lineClass = (vital: Vital) => (vital === selected ? 'text-foreground' : 'text-muted-foreground');
  const percentSpark = (vital: Vital, key: 'cpu' | 'mem', what: string) => {
    const points = toSpark(history, key);
    return (
      <Sparkline
        series={[{ points, className: lineClass(vital) }]}
        max={100}
        windowMs={windowMs}
        gapMs={gapMs}
        heightClass="h-8"
        label={`${what} over the last ${spanLabel(points, windowMs) || 'few minutes'}`}
      />
    );
  };

  const available = availableVitals(snapshot);

  // Left and right step through the cells in reading order and wrap; up and down move a row in the grid; Home and End jump.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = available.indexOf(selected);
    const count = available.length;
    let to: number | null = null;
    if (event.key === 'ArrowRight') to = (at + 1) % count;
    else if (event.key === 'ArrowLeft') to = (at - 1 + count) % count;
    else if (event.key === 'ArrowDown') to = at + 2 < count ? at + 2 : at;
    else if (event.key === 'ArrowUp') to = at - 2 >= 0 ? at - 2 : at;
    else if (event.key === 'Home') to = 0;
    else if (event.key === 'End') to = count - 1;
    if (to === null) return;
    event.preventDefault();
    const next = available[to]!;
    onSelect(next);
    buttons.current[next]?.focus();
  };

  const cell = (vital: Vital, figure: ReactNode, graph: ReactNode, detail: string) => (
    <VitalCell
      key={vital}
      vital={vital}
      selected={vital === selected}
      figure={figure}
      graph={graph}
      detail={detail}
      snapshot={snapshot}
      motion={motion}
      onSelect={() => onSelect(vital)}
      onKeyDown={onKeyDown}
      buttonRef={(el) => { buttons.current[vital] = el; }}
    />
  );

  return (
    <div
      role="tablist"
      aria-label="Host resources"
      className="grid grid-cols-2 border-y border-border [&>*:nth-child(odd)]:border-r [&>*:nth-child(-n+2)]:border-b [&>*]:border-border"
    >
      {cpu && cell(
        'cpu',
        <PercentFigure percent={cpu.percent} />,
        percentSpark('cpu', 'cpu', 'CPU use'),
        cpu.load ? `${cpu.cores} cores · load ${cpu.load[0].toFixed(2)}` : `${cpu.cores} ${cpu.cores === 1 ? 'core' : 'cores'}`,
      )}
      {memory && cell(
        'memory',
        <PercentFigure percent={memory.usedPercent} />,
        percentSpark('memory', 'mem', 'Memory use'),
        `${formatBytes(memory.usedBytes)} of ${formatBytes(memory.totalBytes)}`,
      )}
      {disk && cell(
        'disk',
        <PercentFigure percent={disk.usedPercent} />,
        <Meter percent={disk.usedPercent} motion={motion} />,
        `${formatBytes(disk.availableBytes)} free of ${formatBytes(disk.totalBytes)}`,
      )}
      {network && network.interfaces.length > 0 && cell(
        'network',
        rxParts
          ? <>
              <span className="font-mono tabular text-[1.2rem] leading-none text-foreground">{rxParts.value}</span>
              <span className="text-[0.8rem] text-muted-foreground">{rxParts.unit} in</span>
            </>
          : <span className="text-[1.2rem] text-muted-foreground">-</span>,
        <Sparkline
          series={[{ points: toSpark(history, 'rx'), className: lineClass('network') }, { points: toSpark(history, 'tx'), className: 'text-muted-foreground opacity-60' }]}
          windowMs={windowMs}
          gapMs={gapMs}
          heightClass="h-8"
          label="Network traffic in (bright) and out (dim), all interfaces"
        />,
        tx === null ? 'out -' : `out ${formatRate(tx)}`,
      )}
    </div>
  );
}

/* ── The detail under the vitals ─────────────────────────────────────────── */

function ProcessRow({ process: p, emphasis }: { process: ProcessInfo; emphasis: 'cpu' | 'memory' }) {
  return (
    <div className="flex min-h-[var(--row-unit)] items-center gap-3 text-[0.8rem]">
      <span className="min-w-0 flex-1 truncate">
        <span className="text-foreground">{p.name}</span>
        <span className="ml-1.5 font-mono tabular text-muted-foreground">{p.pid}</span>
      </span>
      <span className={`w-14 shrink-0 text-right font-mono tabular ${emphasis === 'cpu' ? 'text-foreground' : 'text-muted-foreground'}`}>
        {p.cpuPercent === null ? '' : formatPercent(p.cpuPercent)}
      </span>
      <span className={`w-[4.5rem] shrink-0 text-right font-mono tabular ${emphasis === 'memory' ? 'text-foreground' : 'text-muted-foreground'}`}>
        {formatBytes(p.memoryBytes)}
      </span>
    </div>
  );
}

/** Nerve and the gateway first, then the top five by the chosen resource, without repeating the first two. */
function Processes({ snapshot, by }: { snapshot: ResourcesSnapshot; by: 'cpu' | 'memory' }) {
  const processes = snapshot.processes;
  if (!processes) return null;
  const own = [processes.nerve, processes.gateway].filter((p): p is ProcessInfo => p !== null);
  const ownPids = new Set(own.map((p) => p.pid));
  const top = (by === 'cpu' ? processes.topCpu : processes.topMemory).filter((p) => !ownPids.has(p.pid)).slice(0, 5);
  return (
    <section aria-label={by === 'cpu' ? 'Processes by CPU' : 'Processes by memory'}>
      <div className="flex min-h-[var(--row-unit)] items-end gap-3 pb-1 text-[0.8rem]">
        <h4 className="min-w-0 flex-1 font-semibold text-foreground">{by === 'cpu' ? 'Busiest processes' : 'Largest processes'}</h4>
        <span className="w-14 shrink-0 text-right text-muted-foreground" title="Percent of one core, as top shows it: a busy process can pass 100%">CPU</span>
        <span className="w-[4.5rem] shrink-0 text-right text-muted-foreground">Memory</span>
      </div>
      {own.map((p) => <ProcessRow key={`own${p.pid}`} process={p} emphasis={by} />)}
      {own.length > 0 && top.length > 0 && <div className="my-1 border-t border-border" aria-hidden="true" />}
      {top.map((p) => <ProcessRow key={`top${p.pid}`} process={p} emphasis={by} />)}
      {top.length === 0 && by === 'cpu' && (
        <p className="flex min-h-[var(--row-unit)] items-center border-t border-border text-[0.8rem] text-muted-foreground">Nothing else is busy.</p>
      )}
    </section>
  );
}

function PerCore({ percents }: { percents: number[] }) {
  return (
    <div
      className="flex h-6 w-full items-end gap-0.5"
      role="img"
      aria-label={`Per core: ${percents.map((p) => `${Math.round(p)}%`).join(', ')}`}
    >
      {percents.map((percent, i) => (
        <span key={i} className="flex h-full min-w-0 flex-1 items-end bg-border/60">
          <span className={`block w-full ${levelFillClass(resourceLevel(percent))}`} style={{ height: `${Math.max(3, percent)}%` }} />
        </span>
      ))}
    </div>
  );
}

function CpuDetail({ cpu, snapshot }: { cpu: CpuInfo; snapshot: ResourcesSnapshot }) {
  const temps = snapshot.host.temperatures ?? [];
  return (
    <>
      {cpu.perCore && cpu.perCore.length > 1 && (
        <div className="pb-1">
          <Heading>Per core</Heading>
          <PerCore percents={cpu.perCore} />
        </div>
      )}
      <div>
        {cpu.load && <Stat label="Load average (1, 5, 15 min)">{cpu.load.map((n) => n.toFixed(2)).join('  ')}</Stat>}
        {/* The cell already counts the cores; the row names the chip. */}
        {cpu.model && <Stat label="Processor" title={cpu.model}>{cpu.model}</Stat>}
        {cpu.iowait !== null && <Stat label="Waiting on disk (iowait)">{formatPercent(cpu.iowait)}</Stat>}
        {cpu.steal !== null && <Stat label="Taken by the host (steal)" title="Time the hypervisor gave to other machines">{formatPercent(cpu.steal)}</Stat>}
        {temps.map((t, index) => {
          const level = temperatureLevel(t.celsius);
          const word = levelWord(level);
          return (
            <Stat key={`${t.label}-${index}`} label={t.label}>
              <span className={levelTextClass(level)}>{Math.round(t.celsius)} °C{word && <span className="ml-1.5 font-sans">{word}</span>}</span>
            </Stat>
          );
        })}
      </div>
      <Processes snapshot={snapshot} by="cpu" />
    </>
  );
}

function MemoryDetail({ memory, snapshot, motion }: { memory: MemoryInfo; snapshot: ResourcesSnapshot; motion: boolean }) {
  const { swap, tmpfs } = memory;
  return (
    <>
      <div>
        <Stat label="Available">{formatBytes(memory.availableBytes)}</Stat>
        {memory.wiredBytes !== null && <Stat label="Wired">{formatBytes(memory.wiredBytes)}</Stat>}
        {memory.compressedBytes !== null && <Stat label="Compressed">{formatBytes(memory.compressedBytes)}</Stat>}
        {memory.cachedBytes !== null && <Stat label={memory.wiredBytes !== null ? 'File cache' : 'Buffers and cache'}>{formatBytes(memory.cachedBytes)}</Stat>}
        {swap && swap.usedPercent === null && <Stat label="Swap used">{formatBytes(swap.usedBytes)}</Stat>}
        {memory.oomKills !== null && <Stat label="Out-of-memory kills since boot">{memory.oomKills}</Stat>}
        {swap && swap.usedPercent !== null && (
          <MeterRow label="Swap" percent={swap.usedPercent} motion={motion} detail={`${formatBytes(swap.usedBytes)} of ${formatBytes(swap.totalBytes)}`} />
        )}
      </div>
      {tmpfs && tmpfs.length > 0 && (
        // RAM-backed mounts are mostly empty: one line each, with the figure coloured and worded only when it fills.
        <div>
          <Heading>Held in RAM</Heading>
          {tmpfs.map((mount, index) => (
            <div key={`${mount.mount}-${index}`} className="flex min-h-[var(--row-unit)] items-center gap-3 text-[0.8rem]">
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">{mount.mount}</span>
              <span className="shrink-0 font-mono tabular text-muted-foreground">{formatBytes(mount.usedBytes)} of {formatBytes(mount.totalBytes)}</span>
              <span className="w-[5.5rem] shrink-0 text-right"><Reading percent={mount.usedPercent} /></span>
            </div>
          ))}
        </div>
      )}
      <Processes snapshot={snapshot} by="memory" />
    </>
  );
}

function DiskDetail({ snapshot, motion }: { snapshot: ResourcesSnapshot; motion: boolean }) {
  const disks = snapshot.disks;
  if (!disks) return null;
  return (
    <>
      <div>
        {disks.mounts.map((mount, index) => {
          const inodeLevel = resourceLevel(mount.inodesPercent);
          return (
            <MeterRow
              key={`${mount.mount}-${index}`}
              label={mount.mount}
              percent={mount.usedPercent}
              motion={motion}
              detail={
                <>
                  {formatBytes(mount.usedBytes)} used · {formatBytes(mount.availableBytes)} free · {formatBytes(mount.totalBytes)}
                  {mount.inodesPercent !== null && (
                    <span className={inodeLevel === 'ok' ? '' : levelTextClass(inodeLevel)}>
                      {' '}· inodes {formatPercent(mount.inodesPercent)}{levelWord(inodeLevel) && ` ${levelWord(inodeLevel)}`}
                    </span>
                  )}
                </>
              }
            />
          );
        })}
      </div>
      {(disks.readBytesPerSec !== null || disks.writeBytesPerSec !== null) && (
        <div>
          <Heading>Activity</Heading>
          {disks.readBytesPerSec !== null && <Stat label="Read">{formatRate(disks.readBytesPerSec)}</Stat>}
          {disks.writeBytesPerSec !== null && <Stat label="Write">{formatRate(disks.writeBytesPerSec)}</Stat>}
        </div>
      )}
    </>
  );
}

function NetworkDetail({ snapshot }: { snapshot: ResourcesSnapshot }) {
  const interfaces = snapshot.network?.interfaces ?? [];
  return (
    <div>
      <div className="flex min-h-[var(--row-unit)] items-end gap-3 pb-1 text-[0.8rem]">
        <h4 className="min-w-0 flex-1 font-semibold text-foreground">Interfaces</h4>
        <span className="w-[5.5rem] shrink-0 text-right text-muted-foreground">In</span>
        <span className="w-[5.5rem] shrink-0 text-right text-muted-foreground">Out</span>
      </div>
      {interfaces.map((iface) => (
        <div key={iface.name} className="flex min-h-[var(--row-unit)] items-center gap-3 text-[0.8rem]">
          <span className="min-w-0 flex-1 truncate font-mono text-foreground">{iface.name}</span>
          <span className="w-[5.5rem] shrink-0 text-right font-mono tabular text-foreground">{formatRate(iface.rxBytesPerSec) || '-'}</span>
          <span className="w-[5.5rem] shrink-0 text-right font-mono tabular text-foreground">{formatRate(iface.txBytesPerSec) || '-'}</span>
        </div>
      ))}
    </div>
  );
}

/* ── The tab ─────────────────────────────────────────────────────────────── */

function HostHeader({ snapshot, stale }: { snapshot: ResourcesSnapshot; stale: boolean }) {
  const { host } = snapshot;
  const facts = [host.os, host.uptimeSeconds !== null ? `up ${formatUptime(host.uptimeSeconds)}` : null].filter(Boolean).join(' · ');
  return (
    <div className="flex items-start justify-between gap-3 pb-3">
      <div className="min-w-0">
        <h3 className="truncate font-mono text-[0.867rem] font-semibold text-foreground" title={host.hostname ?? undefined}>
          {host.hostname ?? 'This machine'}
        </h3>
        {facts && <p className="text-[0.8rem] text-muted-foreground">{facts}</p>}
      </div>
      {stale && (
        <p role="status" className="shrink-0 pt-px text-right text-[0.8rem] text-operator-text">
          Update failed
          {snapshot.sampledAt > 0 && (
            <span className="block text-muted-foreground">
              showing <span className="font-mono tabular">{new Date(snapshot.sampledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            </span>
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Settings > Host: the machine Nerve runs on. A header says which machine; four vitals (CPU, memory,
 * disk, network) each carry a figure, a 15 minute line and one fact, and double as tabs for the detail
 * under them. It opens on the vital in the worst state. It reads only while it is mounted (Settings open
 * on this tab, the page visible), keeps still under performance mode and reduced motion, and only ever
 * colours (the operator colour from 85%, red from 95%, with the state in words): it never alerts.
 */
export function HostTab() {
  const { performanceMode } = useSettings();
  const { snapshot, history, error } = useSystemResources(true, performanceMode ? HOST_POLL_MS * PERFORMANCE_POLL_FACTOR : HOST_POLL_MS);
  // Chosen once, from the first reading of this visit, then left to the operator: the detail never moves under them.
  // The store may still hold the last visit's reading on the first render, so that one does not choose.
  const [selected, setSelected] = useState<Vital | null>(null);
  const [leftFromLastVisit] = useState(snapshot);
  if (selected === null && snapshot && snapshot !== leftFromLastVisit) {
    const first = worstVital(snapshot);
    if (first) setSelected(first);
  }

  if (!snapshot) {
    return (
      <p role="status" className="py-2 text-[0.8rem] text-muted-foreground">
        {error ? 'The host readout is not available right now.' : 'Reading the host'}
      </p>
    );
  }

  const motion = !performanceMode;
  // A vital whose readings went away (no interfaces any more) hands over to one that is shown.
  const available = availableVitals(snapshot);
  const vital = selected && available.includes(selected) ? selected : worstVital(snapshot);

  return (
    <div>
      <HostHeader snapshot={snapshot} stale={error} />
      {vital && (
        <>
          <Vitals snapshot={snapshot} history={history} selected={vital} onSelect={setSelected} motion={motion} />
          {/* A focus stop of its own: nothing inside it takes focus, so Tab from a vital lands on its detail. */}
          <div
            id="host-vital-panel"
            role="tabpanel"
            tabIndex={0}
            aria-labelledby={`host-vital-${vital}`}
            className="space-y-3 rounded-[2px] pt-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {vital === 'cpu' && snapshot.cpu && <CpuDetail cpu={snapshot.cpu} snapshot={snapshot} />}
            {vital === 'memory' && snapshot.memory && <MemoryDetail memory={snapshot.memory} snapshot={snapshot} motion={motion} />}
            {vital === 'disk' && <DiskDetail snapshot={snapshot} motion={motion} />}
            {vital === 'network' && <NetworkDetail snapshot={snapshot} />}
          </div>
        </>
      )}
      <p className="mt-4 border-t border-border pt-2 text-[0.8rem] text-muted-foreground">
        {[snapshot.host.kernel, `Node ${snapshot.host.nodeVersion}`].filter(Boolean).join(' · ')}. Updates while this tab is open. It only colours: nothing alerts.
      </p>
    </div>
  );
}
