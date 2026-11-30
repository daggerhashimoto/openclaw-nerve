import { useEffect, useRef } from 'react';
import { useSettings } from '@/contexts/SettingsContext';
import {
  formatBytes, formatPercent, formatRate, formatUptime, levelFillClass, levelTextClass, levelWord, resourceLevel,
  temperatureLevel, type ResourceLevel,
} from './format';
import { HOST_POLL_MS, PERFORMANCE_POLL_FACTOR, useSystemResources } from './systemResourcesStore';
import { Sparkline } from './Sparkline';
import { spanLabel, type SparkPoint } from './sparklinePath';
import type {
  CpuInfo, DiskMount, HistoryPoint, MemoryInfo, ProcessInfo, ResourcesSnapshot,
} from './types';

/** A reading with its state in words beside it, so colour is never the only signal. */
function Reading({ percent, level = resourceLevel(percent) }: { percent: number | null | undefined; level?: ResourceLevel }) {
  const text = formatPercent(percent);
  if (!text) return <span className="text-muted-foreground">&ndash;</span>;
  const word = levelWord(level);
  return (
    <span className={`font-mono tabular ${levelTextClass(level)}`}>
      {text}
      {word && <span className="ml-1.5 font-sans">{word}</span>}
    </span>
  );
}

function Stat({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[var(--row-unit)] items-center justify-between gap-3 text-[0.8rem]" title={title}>
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right font-mono tabular text-foreground">{children}</span>
    </div>
  );
}

/** A thin track like the context meter's, neutral until the operator colour at 85% and red at 95%. */
function Meter({ percent, motion }: { percent: number; motion: boolean }) {
  const level = resourceLevel(percent);
  return (
    <div className="h-[2px] w-full overflow-hidden rounded-[1px] bg-border" aria-hidden="true">
      <div
        className={`h-full ${levelFillClass(level)} ${motion ? 'transition-[width,background-color] duration-[120ms] motion-reduce:transition-none' : ''}`}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
  );
}

function MeterRow({ label, percent, detail, motion }: { label: string; percent: number | null; detail: React.ReactNode; motion: boolean }) {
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

function Group({ title, summary, spark, children }: { title: string; summary?: React.ReactNode; spark?: React.ReactNode; children: React.ReactNode }) {
  const id = `host-${title.toLowerCase().replace(/\s+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="border-t border-border pt-1">
      <div className="flex min-h-[var(--row-unit)] items-center gap-3">
        <h4 id={id} className="w-20 shrink-0 text-[0.867rem] font-medium text-foreground">{title}</h4>
        <div className="min-w-0 flex-1">{spark}</div>
        <div className="shrink-0 text-[0.867rem]">{summary}</div>
      </div>
      {children}
    </section>
  );
}

function toSpark(history: HistoryPoint[], key: 'cpu' | 'mem' | 'rx' | 'tx'): SparkPoint[] {
  return history.map((p) => ({ t: p.t, v: p[key] }));
}

function PerCore({ percents }: { percents: number[] }) {
  return (
    <div className="flex min-h-[var(--row-unit)] items-center justify-between gap-3 text-[0.8rem]">
      <span className="shrink-0 text-muted-foreground">Per core</span>
      <div
        className="flex h-4 min-w-0 flex-1 items-end justify-end gap-px"
        role="img"
        aria-label={`Per core: ${percents.map((p) => `${Math.round(p)}%`).join(', ')}`}
      >
        {percents.map((percent, i) => (
          <span key={i} className="flex h-full max-w-2 flex-1 items-end bg-border">
            <span className={`block w-full ${levelFillClass(resourceLevel(percent))}`} style={{ height: `${Math.max(4, percent)}%` }} />
          </span>
        ))}
      </div>
    </div>
  );
}

function CpuGroup({ cpu, history, windowMs, gapMs }: { cpu: CpuInfo; history: HistoryPoint[]; windowMs: number; gapMs: number }) {
  const points = toSpark(history, 'cpu');
  const span = spanLabel(points, windowMs);
  return (
    <Group
      title="CPU"
      summary={<Reading percent={cpu.percent} />}
      spark={<Sparkline series={[{ points, className: 'text-muted-foreground' }]} max={100} windowMs={windowMs} gapMs={gapMs} label={`CPU use over the last ${span || 'few minutes'}`} />}
    >
      {cpu.load && (
        <Stat label="Load average (1, 5, 15 min)">{cpu.load.map((n) => n.toFixed(2)).join('  ')}</Stat>
      )}
      <Stat label="Processor" title={cpu.model ?? undefined}>
        {cpu.cores} {cpu.cores === 1 ? 'core' : 'cores'}{cpu.model ? ` · ${cpu.model}` : ''}
      </Stat>
      {cpu.iowait !== null && <Stat label="Waiting on disk (iowait)">{formatPercent(cpu.iowait)}</Stat>}
      {cpu.steal !== null && <Stat label="Taken by the host (steal)" title="Time the hypervisor gave to other machines">{formatPercent(cpu.steal)}</Stat>}
      {cpu.perCore && cpu.perCore.length > 1 && <PerCore percents={cpu.perCore} />}
    </Group>
  );
}

function MemoryGroup({ memory, history, windowMs, gapMs, motion }: { memory: MemoryInfo; history: HistoryPoint[]; windowMs: number; gapMs: number; motion: boolean }) {
  const points = toSpark(history, 'mem');
  const span = spanLabel(points, windowMs);
  const { swap, tmpfs } = memory;
  return (
    <Group
      title="Memory"
      summary={<Reading percent={memory.usedPercent} />}
      spark={<Sparkline series={[{ points, className: 'text-muted-foreground' }]} max={100} windowMs={windowMs} gapMs={gapMs} label={`Memory use over the last ${span || 'few minutes'}`} />}
    >
      <Stat label="Used">{formatBytes(memory.usedBytes)} of {formatBytes(memory.totalBytes)}</Stat>
      <Stat label="Available">{formatBytes(memory.availableBytes)}</Stat>
      {memory.wiredBytes !== null && <Stat label="Wired">{formatBytes(memory.wiredBytes)}</Stat>}
      {memory.compressedBytes !== null && <Stat label="Compressed">{formatBytes(memory.compressedBytes)}</Stat>}
      {memory.cachedBytes !== null && <Stat label={memory.wiredBytes !== null ? 'File cache' : 'Buffers and cache'}>{formatBytes(memory.cachedBytes)}</Stat>}
      {swap && swap.usedPercent !== null && (
        <MeterRow label="Swap" percent={swap.usedPercent} motion={motion} detail={`${formatBytes(swap.usedBytes)} of ${formatBytes(swap.totalBytes)}`} />
      )}
      {swap && swap.usedPercent === null && <Stat label="Swap used">{formatBytes(swap.usedBytes)}</Stat>}
      {tmpfs?.map((mount) => (
        <MeterRow
          key={mount.mount}
          label={`${mount.mount} (held in RAM)`}
          percent={mount.usedPercent}
          motion={motion}
          detail={`${formatBytes(mount.usedBytes)} of ${formatBytes(mount.totalBytes)}`}
        />
      ))}
      {memory.oomKills !== null && <Stat label="Out-of-memory kills since boot">{memory.oomKills}</Stat>}
    </Group>
  );
}

function DiskDetail({ mount }: { mount: DiskMount }) {
  const inodeLevel = resourceLevel(mount.inodesPercent);
  return (
    <>
      {formatBytes(mount.usedBytes)} used · {formatBytes(mount.availableBytes)} free · {formatBytes(mount.totalBytes)} total
      {mount.inodesPercent !== null && (
        <span className={inodeLevel === 'ok' ? '' : levelTextClass(inodeLevel)}>
          {' '}· inodes {formatPercent(mount.inodesPercent)}{levelWord(inodeLevel) && ` ${levelWord(inodeLevel)}`}
        </span>
      )}
    </>
  );
}

function DisksGroup({ snapshot, motion }: { snapshot: ResourcesSnapshot; motion: boolean }) {
  const disks = snapshot.disks;
  if (!disks) return null;
  return (
    <Group title="Disks">
      {disks.mounts.map((mount) => (
        <MeterRow key={mount.mount} label={mount.mount} percent={mount.usedPercent} motion={motion} detail={<DiskDetail mount={mount} />} />
      ))}
      {disks.readBytesPerSec !== null && <Stat label="Read">{formatRate(disks.readBytesPerSec)}</Stat>}
      {disks.writeBytesPerSec !== null && <Stat label="Write">{formatRate(disks.writeBytesPerSec)}</Stat>}
    </Group>
  );
}

function NetworkGroup({ snapshot, history, windowMs, gapMs }: { snapshot: ResourcesSnapshot; history: HistoryPoint[]; windowMs: number; gapMs: number }) {
  const network = snapshot.network;
  if (!network || network.interfaces.length === 0) return null;
  return (
    <Group
      title="Network"
      spark={
        <Sparkline
          series={[{ points: toSpark(history, 'rx'), className: 'text-foreground' }, { points: toSpark(history, 'tx'), className: 'text-muted-foreground' }]}
          windowMs={windowMs}
          gapMs={gapMs}
          label="Network traffic in (bright) and out (dim), all interfaces"
        />
      }
    >
      {network.interfaces.map((iface) => (
        <Stat key={iface.name} label={iface.name}>
          {iface.rxBytesPerSec === null && iface.txBytesPerSec === null
            ? <span className="text-muted-foreground">&ndash;</span>
            : <>in {formatRate(iface.rxBytesPerSec) || '0 B/s'} · out {formatRate(iface.txBytesPerSec) || '0 B/s'}</>}
        </Stat>
      ))}
    </Group>
  );
}

function ProcessRow({ label, process: p }: { label?: string; process: ProcessInfo }) {
  return (
    <div className="flex min-h-[var(--row-unit)] items-center gap-3 text-[0.8rem]">
      <span className="min-w-0 flex-1 truncate">
        <span className="text-foreground">{label ?? p.name}</span>
        <span className="ml-1.5 font-mono tabular text-muted-foreground">{p.pid}</span>
      </span>
      <span className="w-14 shrink-0 text-right font-mono tabular text-foreground">{p.cpuPercent === null ? '' : formatPercent(p.cpuPercent)}</span>
      <span className="w-[4.5rem] shrink-0 text-right font-mono tabular text-foreground">{formatBytes(p.memoryBytes)}</span>
    </div>
  );
}

function ProcessesGroup({ snapshot }: { snapshot: ResourcesSnapshot }) {
  const processes = snapshot.processes;
  if (!processes) return null;
  const { nerve, gateway, topCpu, topMemory } = processes;
  return (
    <Group title="Processes">
      <div className="flex min-h-[var(--row-unit)] items-center gap-3 text-[0.8rem] text-muted-foreground">
        <span className="min-w-0 flex-1" title="Percent of one core, as top shows it: a busy process can pass 100%">CPU is % of one core</span>
        <span className="w-14 shrink-0 text-right">CPU</span>
        <span className="w-[4.5rem] shrink-0 text-right">Memory</span>
      </div>
      {nerve && <ProcessRow label="Nerve server" process={nerve} />}
      {gateway && <ProcessRow label="OpenClaw gateway" process={gateway} />}
      {topCpu.length > 0 && (
        <>
          <div className="flex min-h-[var(--row-unit)] items-center text-[0.8rem] font-medium text-foreground">Busiest</div>
          {topCpu.map((p) => <ProcessRow key={`c${p.pid}`} process={p} />)}
        </>
      )}
      {topMemory.length > 0 && (
        <>
          <div className="flex min-h-[var(--row-unit)] items-center text-[0.8rem] font-medium text-foreground">Largest</div>
          {topMemory.map((p) => <ProcessRow key={`m${p.pid}`} process={p} />)}
        </>
      )}
    </Group>
  );
}

function SystemGroup({ snapshot }: { snapshot: ResourcesSnapshot }) {
  const { host } = snapshot;
  return (
    <Group title="System">
      {host.hostname && <Stat label="Hostname">{host.hostname}</Stat>}
      {host.os && <Stat label="OS">{host.os}</Stat>}
      {host.kernel && <Stat label="Kernel">{host.kernel}</Stat>}
      <Stat label="Node">{host.nodeVersion}</Stat>
      {host.uptimeSeconds !== null && <Stat label="Up for">{formatUptime(host.uptimeSeconds)}</Stat>}
      {host.temperatures?.map((t) => {
        const level = temperatureLevel(t.celsius);
        const word = levelWord(level);
        return (
          <Stat key={t.label} label={t.label}>
            <span className={levelTextClass(level)}>{Math.round(t.celsius)} °C{word && <span className="ml-1.5 font-sans">{word}</span>}</span>
          </Stat>
        );
      })}
    </Group>
  );
}

interface HostSectionProps {
  /** Changes each time something asks for this section to be scrolled into view (the status bar readout does). */
  scrollRequest?: number;
}

/**
 * The Host section at the bottom of Settings > Connection: the machine Nerve runs on.
 * It reads only while it is on screen, keeps still under performance mode and reduced
 * motion, and only ever colours (the operator colour from 85%, red from 95%): it never alerts.
 */
export function HostSection({ scrollRequest }: HostSectionProps) {
  const { performanceMode } = useSettings();
  const sectionRef = useRef<HTMLElement>(null);

  const { snapshot, history, error } = useSystemResources(true, performanceMode ? HOST_POLL_MS * PERFORMANCE_POLL_FACTOR : HOST_POLL_MS);
  const loaded = snapshot !== null;

  // Land on the section, and once more when its numbers arrive: before them it is too short for the drawer to scroll to it.
  useEffect(() => {
    if (scrollRequest === undefined) return;
    sectionRef.current?.scrollIntoView?.({ block: 'start' });
  }, [scrollRequest, loaded]);

  const motion = !performanceMode;
  const windowMs = snapshot?.historyWindowMs ?? 900_000;
  const gapMs = (snapshot?.intervalMs ?? 2000) * 4;

  return (
    <section ref={sectionRef} id="settings-host" aria-labelledby="settings-host-heading" className="space-y-1 pt-2">
      <h3 id="settings-host-heading" className="settings-heading">Host</h3>
      <p className="text-[0.8rem] text-muted-foreground">
        The machine Nerve runs on. It updates while this tab is open, and only colours: nothing alerts.
      </p>
      {!snapshot && (
        <p role="status" className="py-2 text-[0.8rem] text-muted-foreground">
          {error ? 'The host readout is not available right now.' : 'Reading the host'}
        </p>
      )}
      {snapshot && (
        <div className="pt-1">
          {error && <p className="pb-1 text-[0.8rem] text-muted-foreground">The last update failed. Showing the previous values.</p>}
          {snapshot.cpu && <CpuGroup cpu={snapshot.cpu} history={history} windowMs={windowMs} gapMs={gapMs} />}
          {snapshot.memory && <MemoryGroup memory={snapshot.memory} history={history} windowMs={windowMs} gapMs={gapMs} motion={motion} />}
          <DisksGroup snapshot={snapshot} motion={motion} />
          <NetworkGroup snapshot={snapshot} history={history} windowMs={windowMs} gapMs={gapMs} />
          <ProcessesGroup snapshot={snapshot} />
          <SystemGroup snapshot={snapshot} />
        </div>
      )}
    </section>
  );
}
