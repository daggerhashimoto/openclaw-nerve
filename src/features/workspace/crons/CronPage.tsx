import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { RowClock } from '@/features/sessions/RowClock';
import type { KnownAgent } from '@/features/sessions/useAgents';
import { useKnownModel } from '@/lib/knownModels';
import { shortModelName } from '@/lib/modelLabels';
import { splitModelPin } from '@/lib/modelRef';
import { cronFormOf } from '../cronForm';
import { cronTitle } from '../cronTitle';
import type { CronJob, CronsState, StartedRun } from '../hooks/useCrons';
import { PanelBack, PanelBar, PanelBarEnd, PanelPart, PanelScroll, PanelTitle, useChanges, usePanel } from '../panel';
import { nextRunsSentence, scheduleOfJob, scheduleOnTwoClocks } from '../schedule';
import { CronRuns } from './CronRuns';
import { cronStanding, destinationOf, limitInWords, otherScheduleInWords, placeInWords, resultInWords, stepContextOf } from './cronWords';
import { LongText } from './LongText';
import { byMinute, plannedRuns } from './plannedRuns';
import { nextRunOf } from './upNext';
import { useCronHistory } from './useCronHistory';

/** Far enough for the next three runs of nearly every cron. */
const LOOK_AHEAD_MS = 800 * 86_400_000;

interface CronPageProps {
  job: CronJob;
  agent: KnownAgent;
  now: number;
  zone: string;
  serverZone: string | undefined;
  started: StartedRun | undefined;
  starting: boolean;
  /** The chat in view offers to run this cron again, so its button is the blue one. */
  chatOffersRun: boolean;
  fetchRuns: CronsState['fetchRuns'];
  onBack: () => void;
  onEdit: () => void;
  onRun: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onDelete: (job: CronJob) => void;
  onOpenChat?: (sessionKey: string) => void;
  /** Opens its model and effort in the Models view. */
  onOpenModels?: (id: string) => void;
}

/** One cron: what it does, when, where the result goes, and how it has been going. */
export function CronPage({
  job, agent, now, zone, serverZone, started, starting, chatOffersRun, fetchRuns, onBack, onEdit, onRun, onToggle, onDelete, onOpenChat, onOpenModels,
}: CronPageProps) {
  const { active, lost, wide } = usePanel();
  const changes = useChanges();
  const history = useCronHistory(job, fetchRuns, active && lost.since === null);
  const standing = cronStanding(job, { runs: history.runs, started, agent: agent.name, now });
  const reminder = job.payloadKind === 'systemEvent';
  const name = cronTitle(job);

  const [asking, setAsking] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const bin = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asking) keep.current?.focus();
    else if (asked.current) bin.current?.focus();
    asked.current = asking;
  }, [asking]);

  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || (event.target as Element).closest('[data-owns-escape]')) return;
    if (asking) setAsking(false);
    // Beside its list a page has nowhere to go back to
    else if (!wide) onBack();
    else return;
    event.preventDefault();
  };

  return (
    <div className="contents" onKeyDown={escape}>
      {asking ? (
        <PanelBar role="group" aria-label={`Delete ${name}`}>
          <p className="flex-1 text-heading">Delete this cron?</p>
          <Button ref={keep} size="row" onClick={() => setAsking(false)}>Keep it</Button>
          <Button {...changes} size="row" variant="danger" onClick={() => onDelete(job)}>Delete</Button>
        </PanelBar>
      ) : (
        <PanelBar>
          <PanelBack onClick={onBack}>All crons</PanelBack>
          <PanelBarEnd>
            <ToolButton ref={bin} {...changes} icon={Trash2} label="Delete this cron" onClick={() => setAsking(true)} />
            <ToolButton {...changes} icon={Pencil} label="Edit" word onClick={onEdit} />
            <span className="ml-[0.1333rem] flex items-center gap-[0.6667rem] border-l border-border pl-[0.9333rem]">
              <span className="cron-on-word type-small" aria-hidden="true">{job.enabled ? 'On' : 'Off'}</span>
              <Switch {...changes} checked={job.enabled} aria-label={name} onCheckedChange={(on) => onToggle(job.id, on)} />
            </span>
          </PanelBarEnd>
        </PanelBar>
      )}
      <PanelScroll className="crons">
        <PanelTitle
          agentKey={<AgentKey size={36} name={agent.name} letters={agent.letters} agentId={agent.id} state={standing.state} />}
          title={name}
          action={job.running
            ? job.runningAtMs !== undefined && <span className="type-mono text-live-text"><RowClock since={job.runningAtMs} /></span>
            : <Button {...changes} variant={chatOffersRun ? 'outline' : 'main'} busy={starting} onClick={() => onRun(job.id)}>Run now</Button>}
        >
          <span aria-live="polite">
            <span className={standing.state === 'error' ? 'text-red-text' : standing.state === 'live' ? 'text-live-text' : undefined}>{standing.first}</span> {standing.rest}
          </span>
        </PanelTitle>
        <PanelPart name={reminder ? 'Says' : job.runsAgent === false ? 'Runs' : 'Task'}>
          <CronTask job={job} agent={agent} onOpenModels={onOpenModels} />
        </PanelPart>
        <PanelPart name="When"><CronWhen job={job} now={now} zone={zone} serverZone={serverZone} /></PanelPart>
        {!reminder && <PanelPart name="Then"><p className="cron-said">{resultInWords(destinationOf(job))}</p></PanelPart>}
        <CronRuns
          history={history}
          context={stepContextOf(job, agent.name)}
          started={started}
          now={now}
          zone={zone}
          onOpenChat={onOpenChat}
        />
        <div className="h-[2.1333rem]" />
      </PanelScroll>
    </div>
  );
}

/** What it does, and who does it on what and for how long at most. */
function CronTask({ job, agent, onOpenModels }: Pick<CronPageProps, 'job' | 'agent' | 'onOpenModels'>) {
  if (job.payloadKind === 'systemEvent') {
    return (
      <>
        <LongText text={cronFormOf(job).message} />
        <p className="type-small">Nerve posts it in {agent.name}&apos;s main chat.</p>
      </>
    );
  }
  if (job.runsAgent === false) {
    return (
      <>
        {job.command
          ? <pre className="surface-code max-h-[12rem] overflow-auto whitespace-pre-wrap px-[0.9333rem] pb-[0.7333rem] pt-[0.6667rem] [overflow-wrap:anywhere]">{job.command}</pre>
          : <p className="cron-said">A {job.payloadKind}</p>}
        <p className="type-small mt-[0.3333rem]">A {job.payloadKind}, without an agent. {limitInWords(job.timeoutSeconds)}</p>
      </>
    );
  }
  return (
    <>
      <LongText text={cronFormOf(job).message} />
      <p className="type-small">
        {agent.name} runs it {placeInWords(job)}<CronModel job={job} onOpen={onOpenModels} />. {limitInWords(job.timeoutSeconds)}
      </p>
    </>
  );
}

/** ", with Claude Haiku 5.5, thinking low": only what the cron sets itself. The model leads to the Models view. */
function CronModel({ job, onOpen }: { job: CronJob; onOpen?: (id: string) => void }) {
  const ref = splitModelPin(job.model).model || null;
  const known = useKnownModel(ref);
  if (!ref && !job.thinking) return null;
  const model = ref && shortModelName(ref, known);
  const thinking = job.thinking && `thinking ${job.thinking}`;
  const words = [model, thinking].filter(Boolean).join(', ');
  return (
    <>
      {model ? ', with ' : ', '}
      {onOpen ? <WordButton title="Change model and effort" onClick={() => onOpen(job.id)}>{words}</WordButton> : words}
    </>
  );
}

/** The schedule in words, on both clocks when they differ, and the next three runs. */
function CronWhen({ job, now, zone, serverZone }: Pick<CronPageProps, 'job' | 'now' | 'zone' | 'serverZone'>) {
  const schedule = scheduleOfJob(job);
  const clocks = schedule && scheduleOnTwoClocks(schedule, now, serverZone, zone);
  const next = nextRunOf(job);
  const runs = next === undefined ? [] : byMinute(plannedRuns(job, now, serverZone, now, next + LOOK_AHEAD_MS, 3));
  const saysTime = clocks !== null && / at \d\d:\d\d/.test(clocks.words) && (clocks.clock === null || clocks.here !== null);
  const line = !job.enabled ? 'Off, so nothing is planned.'
    // Once has said its day and its time already
    : schedule?.kind === 'at' ? '' : nextRunsSentence(runs, now, zone, saysTime);
  return (
    <>
      <p className="cron-said">{clocks?.text ?? otherScheduleInWords(job)}</p>
      {line && <p className="type-small">{line}</p>}
    </>
  );
}
