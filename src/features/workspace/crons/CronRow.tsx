import { memo, useMemo, useState, type CSSProperties, type PointerEvent } from 'react';
import { Play } from 'lucide-react';
import { AgentKeyButton } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { KnownAgent } from '@/features/sessions/useAgents';
import type { CronRunEntry } from '../cronReceipts';
import { cronTitle } from '../cronTitle';
import { RUNS_NOT_READ, type CronJob, type StartedRun } from '../hooks/useCrons';
import { useChanges, type PanelPage } from '../panel';
import { daysBetween, runLabel } from '../schedule';
import { cellsBefore, dayRuns, laneMarks, nearestRun } from './cronDay';
import { cronStanding, scheduleLine } from './cronWords';
import { LaneMarks } from './LaneMarks';
import { plannedRuns } from './plannedRuns';
import { nextRunOf } from './upNext';

/** The day in view. `now` is the place of the time now in it, in cells, or null on another day. */
export interface ShownDay {
  start: number;
  end: number;
  now: number | null;
}

/** Whether the runs of the day are known. partly: some may be missing. */
export type RunsRead = 'yes' | 'no' | 'partly';

const NOT_READ: Partial<Record<RunsRead, string>> = {
  no: RUNS_NOT_READ, partly: 'Only some of the runs of this day could be read.',
};

interface CronRowProps {
  job: CronJob;
  agent: KnownAgent;
  day: ShownDay;
  now: number;
  zone: string;
  serverZone: string | undefined;
  runs: readonly CronRunEntry[] | undefined;
  read: RunsRead;
  started: StartedRun | undefined;
  /** Its Run now is on the way to the gateway. */
  starting: boolean;
  picked: boolean;
  onOpen: PanelPage['open'];
  onRun: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
}

/** One cron: its agent, its name and schedule, its day, and its switch. */
export const CronRow = memo(function CronRow({
  job, agent, day, now, zone, serverZone, runs, read, started, starting, picked, onOpen, onRun, onToggle,
}: CronRowProps) {
  const changes = useChanges();
  const name = cronTitle(job);
  const next = nextRunOf(job);
  const standing = useMemo(() => cronStanding(job, { runs, started, agent: agent.name, now }), [job, runs, started, agent.name, now]);
  const failing = standing.state === 'error';
  const inDay = useMemo(() => {
    const planned = plannedRuns(job, now, serverZone, day.start, day.end);
    return dayRuns({ runs: runs ?? [], failing, runningAt: job.runningAtMs, planned, day, zone });
  }, [job, runs, failing, now, day, zone, serverZone]);
  const marks = useMemo(() => laneMarks(inDay), [inDay]);
  const later = day.now !== null && next !== undefined && daysBetween(now, next, zone) > 0 ? runLabel(next, now, zone) : '';
  const gap = NOT_READ[read];

  const [probe, setProbe] = useState<{ name: string; x: number } | null>(null);
  const scrub = (event: PointerEvent<HTMLElement>) => {
    const lane = event.currentTarget.querySelector('.cron-lane')?.getBoundingClientRect();
    if (!lane || event.pointerType === 'touch') return;
    const unit = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 15;
    const x = (event.clientX - lane.left) / unit;
    const width = lane.width / unit;
    const over = event.clientY >= lane.top && event.clientY <= lane.bottom && x > -6 && x < width + 6;
    const near = over ? nearestRun(inDay, x, width) : null;
    setProbe((was) => (was?.name === near?.run.name && was?.x === near?.x ? was : near && { name: near.run.name, x: near.x }));
  };

  return (
    <article
      className="cron-row cron-job key-acts"
      aria-label={name}
      data-off={job.enabled ? undefined : ''}
      data-more={standing.trouble || gap ? '' : undefined}
      data-picked={picked ? '' : undefined}
      onPointerMove={scrub}
      onPointerLeave={() => setProbe(null)}
    >
      <AgentKeyButton
        {...changes}
        name={agent.name}
        letters={agent.letters}
        agentId={agent.id}
        state={standing.state}
        act={<Play />}
        aria-label={job.running ? `${name} is running` : `Run ${name} now`}
        title={job.running ? `${name} is running` : `Run ${name} now`}
        aria-busy={starting || undefined}
        onClick={() => onRun(job.id)}
      />
      <div className="min-w-0">
        <h3 className="type-card">
          <button type="button" className="cron-open" data-row={job.id} aria-current={picked ? 'page' : undefined} onClick={(event) => onOpen(job.id, event)}>{name}</button>
        </h3>
        <p className="type-small [overflow-wrap:anywhere]">{scheduleLine(job, { now, serverZone, zone })}</p>
      </div>
      <div className="cron-lane" role="img" aria-label={`${standing.first} ${standing.rest}`.trim()}>
        <LaneMarks marks={marks} until={cellsBefore(later)} />
        {later && <span className="cron-later type-mono">{later}</span>}
        {day.now !== null && <i className="cron-now" style={{ '--at': day.now.toFixed(2) } as CSSProperties} />}
        {probe && <span className="cron-probe type-mono text-heading" style={{ left: `${probe.x / 15}rem` }}>{probe.name}</span>}
      </div>
      <Switch {...changes} checked={job.enabled} aria-label={name} onCheckedChange={(on) => onToggle(job.id, on)} />
      {standing.trouble && (
        <div className="cron-trouble">
          <p className="type-text text-red-text">{standing.trouble}{gap && <span className="type-small block">{gap}</span>}</p>
          <Button {...changes} size="row" aria-label="Run now" busy={starting} onClick={() => onRun(job.id)}>Run</Button>
        </div>
      )}
      {!standing.trouble && gap && <div className="cron-trouble"><p className="type-small">{gap}</p></div>}
    </article>
  );
});
