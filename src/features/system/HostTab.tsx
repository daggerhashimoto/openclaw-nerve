import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Meter } from '@/components/ui/Meter';
import { useSettings } from '@/contexts/SettingsContext';
import { SettingNote, SettingsPart } from '@/features/settings/parts';
import { formatClock } from '@/lib/timeWords';
import {
  formatBytes, formatPercent, formatRate, formatUptime, levelFillClass, levelMeterTone, levelTextClass, levelWord, primaryMount, resourceLevel,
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
  if (!text) return <span className="type-mono">-</span>;
  const word = levelWord(level);
  return (
    <span className={`type-mono ${levelTextClass(level)}`}>
      {text}
      {word && <span className="type-small ml-[0.4rem] text-inherit">{word}</span>}
    </span>
  );
}

function Stat({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="host-line" title={title}>
      <span className="type-small shrink-0">{label}</span>
      <span className="type-mono truncate text-foreground">{children}</span>
    </div>
  );
}

function MeterRow({ label, percent, detail }: { label: string; percent: number | null; detail: ReactNode }) {
  return (
    <div className="pb-[0.8rem] first:pt-[0.2667rem]">
      <div className="host-line">
        <span className="min-w-0 truncate text-heading">{label}</span>
        <Reading percent={percent} />
      </div>
      {percent !== null && <Meter percent={percent} tone={levelMeterTone(resourceLevel(percent))} />}
      <p className="type-small mt-[0.4rem]">{detail}</p>
    </div>
  );
}

/* ── The vitals ──────────────────────────────────────────────────────────── */

interface VitalCellProps {
  vital: Vital;
  selected: boolean;
  figure: ReactNode;
  graph: ReactNode;
  detail: string;
  snapshot: ResourcesSnapshot;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}

function VitalCell({ vital, selected, figure, graph, detail, snapshot, onSelect, onKeyDown, buttonRef }: VitalCellProps) {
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
      className="host-vital focus-inside"
    >
      <span className={`type-small ${selected ? 'text-heading' : ''}`}>{VITAL_LABEL[vital]}</span>
      <span className="flex items-baseline gap-[0.4rem] whitespace-nowrap">{figure}</span>
      <span className="host-vital-graph">{graph}</span>
      {flag
        ? (
          <span className={`type-small flex min-w-0 flex-wrap gap-x-[0.2667rem] ${levelTextClass(flag.level)}`}>
            <span className="min-w-0 truncate" title={flag.label}>{flag.label}</span>
            <span className="shrink-0 whitespace-nowrap">{flag.reading}</span>
          </span>
        )
        : <span className="type-small min-w-0">{detail}</span>}
    </button>
  );
}

/** A percent as the cell's figure: large, in the level's colour, the state word beside it. */
function PercentFigure({ percent }: { percent: number | null | undefined }) {
  const text = formatPercent(percent);
  if (!text) return <span className="type-title text-muted-foreground">-</span>;
  const level = resourceLevel(percent);
  const word = levelWord(level);
  return (
    <>
      <span className={`type-title tabular ${level === 'ok' ? '' : levelTextClass(level)}`}>{text}</span>
      {word && <span className={`type-small ${levelTextClass(level)}`}>{word}</span>}
    </>
  );
}

interface VitalsProps {
  snapshot: ResourcesSnapshot;
  history: HistoryPoint[];
  selected: Vital;
  onSelect: (vital: Vital) => void;
}

function Vitals({ snapshot, history, selected, onSelect }: VitalsProps) {
  const buttons = useRef<Partial<Record<Vital, HTMLButtonElement | null>>>({});
  const windowMs = snapshot.historyWindowMs;
  const gapMs = snapshot.intervalMs * 4;
  const { cpu, memory, network } = snapshot;
  const disk = diskOf(snapshot);
  const rx = network ? network.interfaces.reduce<number | null>((sum, i) => (i.rxBytesPerSec === null ? sum : (sum ?? 0) + i.rxBytesPerSec), null) : null;
  const tx = network ? network.interfaces.reduce<number | null>((sum, i) => (i.txBytesPerSec === null ? sum : (sum ?? 0) + i.txBytesPerSec), null) : null;
  const rxParts = splitRate(rx);

  const lineClass = (vital: Vital) => (vital === selected ? 'text-info' : 'text-muted-foreground');
  const percentSpark = (vital: Vital, key: 'cpu' | 'mem', what: string) => {
    const points = toSpark(history, key);
    return (
      <Sparkline
        series={[{ points, className: lineClass(vital) }]}
        max={100}
        windowMs={windowMs}
        gapMs={gapMs}
        heightClass="h-full"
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
      onSelect={() => onSelect(vital)}
      onKeyDown={onKeyDown}
      buttonRef={(el) => { buttons.current[vital] = el; }}
    />
  );

  return (
    <div
      role="tablist"
      aria-label="Host resources"
      className="host-vitals"
    >
      {cpu && cell(
        'cpu',
        <PercentFigure percent={cpu.percent} />,
        percentSpark('cpu', 'cpu', 'CPU use'),
        cpu.load ? `${cpu.cores} cores, load ${cpu.load[0].toFixed(2)}` : `${cpu.cores} ${cpu.cores === 1 ? 'core' : 'cores'}`,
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
        <Meter percent={disk.usedPercent} tone={levelMeterTone(resourceLevel(disk.usedPercent))} />,
        `${formatBytes(disk.availableBytes)} free of ${formatBytes(disk.totalBytes)}`,
      )}
      {network && network.interfaces.length > 0 && cell(
        'network',
        rxParts
          ? <>
              <span className="type-title tabular">{rxParts.value}</span>
              <span className="type-small">{rxParts.unit} in</span>
            </>
          : <span className="type-title text-muted-foreground">-</span>,
        <Sparkline
          series={[{ points: toSpark(history, 'rx'), className: lineClass('network') }, { points: toSpark(history, 'tx'), className: 'text-muted-foreground opacity-60' }]}
          windowMs={windowMs}
          gapMs={gapMs}
          heightClass="h-full"
          label="Network traffic in (bright) and out (dim), all interfaces"
        />,
        tx === null ? '' : `${formatRate(tx)} out`,
      )}
    </div>
  );
}

/* ── The detail under the vitals ─────────────────────────────────────────── */

/** Columns of numbers under a head, as wide as their longest reading. */
const CELL = 'type-mono w-[5.0667rem] shrink-0 text-right';

function ProcessRow({ process: p, emphasis }: { process: ProcessInfo; emphasis: 'cpu' | 'memory' }) {
  return (
    <div className="host-line">
      <span className="min-w-0 flex-1 truncate">
        <span>{p.name}</span> <span className="type-mono ml-[0.2667rem]">{p.pid}</span>
      </span>
      <span className={`${CELL} ${emphasis === 'cpu' ? 'text-foreground' : ''}`}>{p.cpuPercent === null ? '' : formatPercent(p.cpuPercent)}</span>
      <span className={`${CELL} ${emphasis === 'memory' ? 'text-foreground' : ''}`}>{formatBytes(p.memoryBytes)}</span>
    </div>
  );
}

/** What stands over the columns of a part. */
function Heads({ names, titles = [] }: { names: readonly string[]; titles?: readonly string[] }) {
  return (
    <span className="flex gap-[0.8rem]">
      {names.map((name, index) => <span key={name} title={titles[index]} className="type-small w-[5.0667rem] shrink-0 text-right">{name}</span>)}
    </span>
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
    <SettingsPart
      name={by === 'cpu' ? 'Busiest processes' : 'Largest processes'}
      side={<Heads names={['CPU', 'Memory']} titles={['Percent of one core, as top shows it: a busy process can pass 100%']} />}
    >
      {own.map((p) => <ProcessRow key={`own${p.pid}`} process={p} emphasis={by} />)}
      {own.length > 0 && top.length > 0 && <div className="my-[0.2667rem] border-t border-border" aria-hidden="true" />}
      {top.map((p) => <ProcessRow key={`top${p.pid}`} process={p} emphasis={by} />)}
      {top.length === 0 && by === 'cpu' && <p className="type-small border-t border-border pt-[0.4rem]">Nothing else is busy.</p>}
    </SettingsPart>
  );
}

function PerCore({ percents }: { percents: number[] }) {
  return (
    <div className="host-cores" role="img" aria-label={`Per core: ${percents.map((p) => `${Math.round(p)}%`).join(', ')}`}>
      {percents.map((percent, i) => (
        <span key={i}><span className={levelFillClass(resourceLevel(percent))} style={{ height: `${Math.max(3, percent)}%` }} /></span>
      ))}
    </div>
  );
}

function CpuDetail({ cpu, snapshot }: { cpu: CpuInfo; snapshot: ResourcesSnapshot }) {
  const temps = snapshot.host.temperatures ?? [];
  const hasFacts = Boolean(cpu.load || cpu.model || cpu.iowait !== null || cpu.steal !== null || temps.length > 0);
  return (
    <>
      {cpu.perCore && cpu.perCore.length > 1 && <SettingsPart name="Per core"><PerCore percents={cpu.perCore} /></SettingsPart>}
      {hasFacts && (
        <SettingsPart name="Processor">
          {cpu.load && <Stat label="Load average (1, 5, 15 min)">{cpu.load.map((n) => n.toFixed(2)).join('  ')}</Stat>}
          {/* The cell already counts the cores; the row names the chip. */}
          {cpu.model && <Stat label="Model" title={cpu.model}>{cpu.model}</Stat>}
          {cpu.iowait !== null && <Stat label="Waiting on disk (iowait)">{formatPercent(cpu.iowait)}</Stat>}
          {cpu.steal !== null && <Stat label="Taken by the host (steal)" title="Time the hypervisor gave to other machines">{formatPercent(cpu.steal)}</Stat>}
          {temps.map((t, index) => {
            const level = temperatureLevel(t.celsius);
            const word = levelWord(level);
            return (
              <Stat key={`${t.label}-${index}`} label={t.label}>
                <span className={levelTextClass(level)}>{Math.round(t.celsius)} °C{word && <span className="type-small ml-[0.4rem] text-inherit">{word}</span>}</span>
              </Stat>
            );
          })}
        </SettingsPart>
      )}
      <Processes snapshot={snapshot} by="cpu" />
    </>
  );
}

function MemoryDetail({ memory, snapshot }: { memory: MemoryInfo; snapshot: ResourcesSnapshot }) {
  const { swap, tmpfs } = memory;
  return (
    <>
      <SettingsPart name="Memory">
        <Stat label="Available">{formatBytes(memory.availableBytes)}</Stat>
        {memory.wiredBytes !== null && <Stat label="Wired">{formatBytes(memory.wiredBytes)}</Stat>}
        {memory.compressedBytes !== null && <Stat label="Compressed">{formatBytes(memory.compressedBytes)}</Stat>}
        {memory.cachedBytes !== null && <Stat label={memory.wiredBytes !== null ? 'File cache' : 'Buffers and cache'}>{formatBytes(memory.cachedBytes)}</Stat>}
        {swap && swap.usedPercent === null && <Stat label="Swap used">{formatBytes(swap.usedBytes)}</Stat>}
        {memory.oomKills !== null && <Stat label="Out-of-memory kills since boot">{memory.oomKills}</Stat>}
        {swap && swap.usedPercent !== null && (
          <MeterRow label="Swap" percent={swap.usedPercent} detail={`${formatBytes(swap.usedBytes)} of ${formatBytes(swap.totalBytes)}`} />
        )}
      </SettingsPart>
      {tmpfs && tmpfs.length > 0 && (
        // RAM-backed mounts are mostly empty: one line each, with the figure coloured and worded only when it fills.
        <SettingsPart name="Held in RAM">
          {tmpfs.map((mount, index) => (
            <div key={`${mount.mount}-${index}`} className="host-line">
              <span className="type-mono min-w-0 flex-1 truncate text-foreground">{mount.mount}</span>
              <span className="type-mono shrink-0">{formatBytes(mount.usedBytes)} of {formatBytes(mount.totalBytes)}</span>
              <span className="w-[5.8667rem] shrink-0"><Reading percent={mount.usedPercent} /></span>
            </div>
          ))}
        </SettingsPart>
      )}
      <Processes snapshot={snapshot} by="memory" />
    </>
  );
}

function DiskDetail({ snapshot }: { snapshot: ResourcesSnapshot }) {
  const disks = snapshot.disks;
  if (!disks) return null;
  return (
    <>
      <SettingsPart name="Disks">
        {disks.mounts.map((mount, index) => {
          const inodeLevel = resourceLevel(mount.inodesPercent);
          return (
            <MeterRow
              key={`${mount.mount}-${index}`}
              label={mount.mount}
              percent={mount.usedPercent}
              detail={
                <>
                  {formatBytes(mount.usedBytes)} of {formatBytes(mount.totalBytes)} used, {formatBytes(mount.availableBytes)} free
                  {mount.inodesPercent !== null && (
                    <>
                      {', '}
                      <span className={inodeLevel === 'ok' ? '' : levelTextClass(inodeLevel)}>
                        inodes {formatPercent(mount.inodesPercent)}{levelWord(inodeLevel) && ` ${levelWord(inodeLevel)}`}
                      </span>
                    </>
                  )}
                </>
              }
            />
          );
        })}
      </SettingsPart>
      {(disks.readBytesPerSec !== null || disks.writeBytesPerSec !== null) && (
        <SettingsPart name="Activity">
          {disks.readBytesPerSec !== null && <Stat label="Read">{formatRate(disks.readBytesPerSec)}</Stat>}
          {disks.writeBytesPerSec !== null && <Stat label="Write">{formatRate(disks.writeBytesPerSec)}</Stat>}
        </SettingsPart>
      )}
    </>
  );
}

function NetworkDetail({ snapshot }: { snapshot: ResourcesSnapshot }) {
  return (
    <SettingsPart name="Interfaces" side={<Heads names={['In', 'Out']} />}>
      {(snapshot.network?.interfaces ?? []).map((iface) => (
        <div key={iface.name} className="host-line">
          <span className="type-mono min-w-0 flex-1 truncate text-foreground">{iface.name}</span>
          <span className={`${CELL} text-foreground`}>{formatRate(iface.rxBytesPerSec) || '-'}</span>
          <span className={`${CELL} text-foreground`}>{formatRate(iface.txBytesPerSec) || '-'}</span>
        </div>
      ))}
    </SettingsPart>
  );
}

/* ── The tab ─────────────────────────────────────────────────────────────── */

function HostHeader({ snapshot, stale }: { snapshot: ResourcesSnapshot; stale: boolean }) {
  const { host } = snapshot;
  const facts = [host.os, host.uptimeSeconds !== null ? `up ${formatUptime(host.uptimeSeconds)}` : null].filter(Boolean).join(', ');
  return (
    <div className="settings-part">
      <h3 className="type-title truncate" title={host.hostname ?? undefined}>{host.hostname ?? 'This machine'}</h3>
      {facts && <p className="type-small">{facts}</p>}
      {stale && (
        <div className="pt-[0.6667rem]">
          <SettingNote state="error" role="status">
            The last reading failed.{snapshot.sampledAt > 0 && ` These numbers are from ${formatClock(snapshot.sampledAt)}.`}
          </SettingNote>
        </div>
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
      <div className="settings-part">
        <p role="status" className="type-title">{error ? 'The readings did not come' : 'Reading the host'}</p>
        {error && <p className="type-small">Nerve did not answer. It tries again while this tab is open.</p>}
      </div>
    );
  }

  // A vital whose readings went away (no interfaces any more) hands over to one that is shown.
  const available = availableVitals(snapshot);
  const vital = selected && available.includes(selected) ? selected : worstVital(snapshot);

  return (
    <>
      <HostHeader snapshot={snapshot} stale={error} />
      {vital && (
        <>
          <Vitals snapshot={snapshot} history={history} selected={vital} onSelect={setSelected} />
          {/* A focus stop of its own: nothing inside it takes focus, so Tab from a vital lands on its detail. */}
          <div id="host-vital-panel" role="tabpanel" tabIndex={0} aria-labelledby={`host-vital-${vital}`} className="focus-inside">
            {vital === 'cpu' && snapshot.cpu && <CpuDetail cpu={snapshot.cpu} snapshot={snapshot} />}
            {vital === 'memory' && snapshot.memory && <MemoryDetail memory={snapshot.memory} snapshot={snapshot} />}
            {vital === 'disk' && <DiskDetail snapshot={snapshot} />}
            {vital === 'network' && <NetworkDetail snapshot={snapshot} />}
          </div>
        </>
      )}
      <p className="type-small border-t border-border px-(--settings-side) py-[0.9333rem]">
        {[snapshot.host.kernel, `Node ${snapshot.host.nodeVersion}`].filter(Boolean).join(', ')}. It reads while this tab is open, and never alerts.
      </p>
    </>
  );
}
