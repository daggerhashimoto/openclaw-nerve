/**
 * CronsTab: visual cron job management.
 *
 * Each job is a row in the Night light world: its pane is blue while a run is in
 * flight, red when the last run of an enabled job broke, and off otherwise. The
 * name toggles history. The settings menu keeps shortcuts available on smaller screens.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { RefreshCw, Play, Plus, Trash2, Pencil, History, Loader2, Ellipsis, ChevronRight, Clock3 } from 'lucide-react';
import { WorkspaceFilter } from '../WorkspaceFilter';
import { cronRunsUrl, type CronJob, type CronRun, type CronsState } from '../hooks/useCrons';
import { CronDialog } from './CronDialog';
import { useSessionContext } from '@/contexts/SessionContext';
import { Pane } from '@/components/ui/Pane';
import { paneStateLabel, type PaneState } from '@/lib/paneState';
import { CronReceiptFacts } from '../CronReceiptFacts';
import { goodCheckSince, isFailedCronStatus, isOkCronStatus } from '../cronStatus';
import { cronTitle } from '../cronTitle';
import { EffortBars } from '@/features/models/EffortBars';
import { useKnownModel } from '@/lib/knownModels';
import { modelDisplay, modelRefDisplay } from '@/lib/modelLabels';
import { splitModelPin } from '@/lib/modelRef';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';

type CronRowJob = CronJob;

/** What a job without an agent is, where the others name their model. */
const NO_AGENT_LABELS: Partial<Record<CronJob['payloadKind'], string>> = { systemEvent: 'Main thread event', command: 'Command' };

/** On, its last run failed, and no check since says it is well again. */
function isBroken(job: CronJob): boolean {
  const ranAt = job.lastRun ? Date.parse(job.lastRun) : undefined;
  return job.enabled && isFailedCronStatus(job.lastStatus) && goodCheckSince(job, ranAt) === undefined;
}

function everyPhrase(count: number, unit: string): string {
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

/** Convert cron-like schedule to human-readable string */
function humanSchedule(job: CronJob): string {
  if (job.scheduleKind === 'at' && job.at) {
    try {
      return `Once on ${new Date(job.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
    } catch {
      return `At: ${job.at}`;
    }
  }
  if (job.scheduleKind === 'every' && job.everyMs) {
    const mins = job.everyMs / 60000;
    if (mins < 60) return everyPhrase(mins, 'minute');
    const hours = mins / 60;
    if (hours < 24) return everyPhrase(hours, 'hour');
    return everyPhrase(hours / 24, 'day');
  }
  if (job.scheduleKind === 'cron' && job.schedule) {
    return parseCronExpression(job.schedule);
  }
  return 'Unknown schedule';
}

function parseCronExpression(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length < 5) return expr;
  const [min, hour, dom, , dow] = parts;

  if (min === '0' && hour !== '*' && dom === '*' && dow === '*') {
    return `Every day at ${hour}:00`;
  }
  if (min === '0' && hour !== '*' && dom === '*' && dow === '1') {
    return `Every Monday at ${hour}:00`;
  }
  if (min.startsWith('*/')) {
    return `Every ${min.slice(2)} minutes`;
  }
  if (hour.startsWith('*/')) {
    return `Every ${hour.slice(2)} hours`;
  }
  return expr;
}

function relativeTime(ts: string): string {
  const diff = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function relativeUntil(ts: string): string {
  const diff = new Date(ts).getTime() - Date.now();
  if (Number.isNaN(diff)) return 'unknown';
  if (diff <= 0) return 'due now';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'in <1m';
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const remMins = mins % 60;
    return remMins === 0 ? `in ${hours}h` : `in ${hours}h ${remMins}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0 ? `in ${days}d` : `in ${days}d ${remHours}h`;
}

function fullTime(ts?: string): string | undefined {
  if (!ts) return undefined;
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? ts : date.toLocaleString();
}

const menuItemClass =
  'flex min-h-[var(--row-unit)] w-full items-center gap-2 px-2.5 text-[0.867rem] text-foreground transition-colors duration-[120ms] hover:bg-raised max-sm:min-h-11';

/** What a job's agent runs on, and the way to change it. A job that sets no model takes its agent's. */
function CronModel({ job, onOpen }: { job: CronJob; onOpen?: (id: string) => void }) {
  const ref = splitModelPin(job.model).model || null;
  const known = useKnownModel(ref);
  const name = ref === null ? 'Default model' : (known ? modelDisplay(known) : modelRefDisplay(ref)).name;
  const words = (
    <>
      <span className={ref === null ? 'truncate' : 'truncate font-mono text-foreground'}>{name}</span>
      {job.thinking && (
        <span className="flex shrink-0 items-center gap-1.5 text-foreground">
          <EffortBars effort={job.thinking} levels={known?.levels} />
          {job.thinking}
        </span>
      )}
    </>
  );
  if (!onOpen) return <span className="flex min-w-0 items-center gap-2.5">{words}</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(job.id)}
      title="Change model and effort"
      aria-label={`${cronTitle(job)} runs on ${[name, job.thinking].filter(Boolean).join(', ')}. Change`}
      className="job-model -mx-1 flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[3px] px-1 text-left transition-colors duration-[120ms] hover:bg-accent max-sm:min-h-11"
    >
      {words}
    </button>
  );
}

function CronRow({ job, starting, consumeFocus, onToggle, onRun, onDelete, onEdit, onFetchRuns, onOpenModels }: {
  job: CronRowJob;
  starting: boolean;
  /** Only the requested job can claim a pending jump from the Desk. */
  consumeFocus?: () => boolean;
  onToggle: (id: string, enabled: boolean) => void;
  onRun: (id: string) => Promise<boolean | undefined>;
  onDelete: (id: string) => void;
  onEdit: (job: CronJob) => void;
  onFetchRuns: (id: string, onCoverage?: (note: string) => void) => Promise<CronRun[]>;
  onOpenModels?: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [coverage, setCoverage] = useState('');
  const [shown, setShown] = useState(20);
  const [runs, setRuns] = useState<CronRun[]>([]);
  const running = starting || Boolean(job.running);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const deleteTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const actionsRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);

  // Cleanup delete confirmation timer
  useEffect(() => () => clearTimeout(deleteTimerRef.current), []);

  useEffect(() => {
    if (!actionsOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!actionsRef.current?.contains(event.target as Node)) {
        setActionsOpen(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || actionsRef.current?.closest('[hidden], [inert]')) return;
      // Used up here, so the app's own Escape (which stops a running reply) stands down.
      event.preventDefault();
      setActionsOpen(false);
      actionsRef.current?.querySelector('button')?.focus();
    };

    actionsRef.current?.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
    document.addEventListener('mousedown', handlePointerDown);
    // Capture phase, so a menu open inside a panel or drawer closes before it.
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [actionsOpen]);

  const historyUnavailable = useGatewayRouteUnsupported(cronRunsUrl(job.id));

  const showRuns = useCallback(() => onFetchRuns(job.id, setCoverage).then(history => {
    setShown(20);
    setRuns(history);
    setExpanded(true);
  }), [job.id, onFetchRuns]);

  const handleExpand = useCallback(async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    await showRuns();
  }, [expanded, showRuns]);

  // Asked for from outside the tab: bring the row into view and open its history, once per request
  useEffect(() => {
    if (!consumeFocus?.()) return;
    rowRef.current?.scrollIntoView?.({ block: 'start' });
    void showRuns();
  }, [consumeFocus, showRuns]);

  const handleRun = useCallback(async () => {
    const ok = await onRun(job.id);
    if (ok && expanded) setRuns(await onFetchRuns(job.id, setCoverage));
  }, [expanded, job.id, onFetchRuns, onRun]);

  const handleDeleteClick = useCallback(() => {
    if (confirmingDelete) {
      clearTimeout(deleteTimerRef.current);
      setConfirmingDelete(false);
      setActionsOpen(false);
      onDelete(job.id);
    } else {
      setConfirmingDelete(true);
      deleteTimerRef.current = setTimeout(() => setConfirmingDelete(false), 3000);
    }
  }, [confirmingDelete, job.id, onDelete]);

  const name = cronTitle(job);
  const lastOk = isOkCronStatus(job.lastStatus);
  const broken = isBroken(job);
  const paneState: PaneState = running ? 'live' : broken ? 'error' : 'off';
  const schedule = humanSchedule(job);
  const outcome = lastOk ? 'Completed'
    : isFailedCronStatus(job.lastStatus) ? 'Failed' : job.lastStatus === 'skipped' ? 'Skipped' : 'Unknown';
  const historyLabel = expanded ? 'Hide run history' : 'Show run history';

  return (
    <div ref={rowRef} data-enabled={job.enabled} data-state={paneState} className="ws-job group relative transition-colors duration-[120ms] hover:bg-raised">
      <div className="job-head flex min-h-[var(--row-unit)] items-center gap-2 pl-3 pr-1">
        <Pane state={paneState} label={paneStateLabel(paneState)} />
        <button
          type="button"
          onClick={handleExpand}
          aria-expanded={expanded}
          title={historyLabel}
          className={`job-name min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent text-left text-[0.867rem] transition-colors duration-[120ms] ${
            job.enabled ? 'text-foreground' : 'text-muted-foreground'
          }`}
        >
          <span className="ws-clamp" title={name}>{name}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
        <div className="relative flex shrink-0 items-center gap-0.5">
          {/* The menu also carries these shortcuts on touch and narrow screens. */}
          <div className="job-shortcuts">
            <button
              type="button"
              onClick={handleRun}
              disabled={running}
              className="shell-icon-button disabled:cursor-wait disabled:opacity-60"
              title={running ? 'Running…' : 'Run now'}
              aria-label={`Run ${name}`}
            >
              {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            </button>
            <button
              type="button"
              onClick={handleExpand}
              className="shell-icon-button"
              data-active={expanded ? 'true' : 'false'}
              title={historyLabel}
              aria-label={historyLabel}
              aria-expanded={expanded}
            >
              <History size={14} />
            </button>
          </div>
          <button
            type="button"
            onClick={() => onToggle(job.id, !job.enabled)}
            className="job-toggle"
            role="switch"
            aria-checked={job.enabled}
            data-active={job.enabled ? 'true' : 'false'}
            title={job.enabled ? 'Pause job' : 'Enable job'}
            aria-label={`Schedule ${name}`}
          >
            <span className="job-switch" aria-hidden="true" />
          </button>
          <div ref={actionsRef} className="relative">
            <button
              type="button"
              onClick={() => setActionsOpen((open) => !open)}
              className="shell-icon-button"
              data-active={actionsOpen ? 'true' : 'false'}
              title="Cron settings"
              aria-label={`Cron settings for ${name}`}
              aria-expanded={actionsOpen}
            >
              <Ellipsis size={17} aria-hidden="true" />
            </button>
            {actionsOpen && (
              <div className="ws-popover absolute right-0 top-full z-20 mt-1 min-w-[160px] rounded-[3px] border border-border bg-popover py-1 nerve-menu-shadow">
                <button
                  type="button"
                  onClick={() => { setActionsOpen(false); void handleRun(); }}
                  disabled={running}
                  className={`${menuItemClass} disabled:opacity-60`}
                >
                  <Play size={14} className="text-muted-foreground" />
                  <span>Run now</span>
                </button>
                <button
                  type="button"
                  onClick={() => { setActionsOpen(false); void handleExpand(); }}
                  className={menuItemClass}
                >
                  <History size={14} className="text-muted-foreground" />
                  <span>{expanded ? 'Hide history' : 'Show history'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsOpen(false);
                    onEdit(job);
                  }}
                  className={menuItemClass}
                  aria-label={`Edit ${name}`}
                >
                  <Pencil size={14} className="text-muted-foreground" />
                  <span>Edit</span>
                </button>
                <button
                  type="button"
                  onClick={handleDeleteClick}
                  className={`${menuItemClass} ${
                    confirmingDelete ? 'text-destructive' : 'hover:text-destructive'
                  }`}
                  aria-label={confirmingDelete ? `Confirm delete ${name}` : `Delete ${name}`}
                >
                  <Trash2 size={14} className={confirmingDelete ? undefined : 'text-muted-foreground'} />
                  <span>{confirmingDelete ? 'Confirm delete' : 'Delete'}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="job-info space-y-0.5 pb-2 pl-[1.917rem] pr-3 text-[0.8rem] leading-5 text-muted-foreground">
        <div className="job-schedule">
          <span title={schedule}><Clock3 size={12} aria-hidden="true" />{schedule}</span>
          {job.enabled && job.nextRun && (
            <span className="job-next" title={fullTime(job.nextRun)}>Next {relativeUntil(job.nextRun)}</span>
          )}
          {!job.enabled && <span>Paused</span>}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-3">
          {job.runsAgent === false
            ? <span className="min-w-0 truncate">{NO_AGENT_LABELS[job.payloadKind] ?? 'Script'}</span>
            : <CronModel job={job} onOpen={onOpenModels} />}
          <span className="job-last shrink-0 font-mono tabular" title={fullTime(job.lastRun)}>
            {job.lastRun ? (
              <>
                <span className="job-outcome">{outcome} </span>
                {relativeTime(job.lastRun)}
              </>
            ) : 'no runs yet'}
          </span>
        </div>

        <div aria-live="polite" aria-atomic="true">
          {running && (
            <div className="text-live-text">Running now.</div>
          )}
          {job.lastError && !lastOk && !running && (
            <div className={`line-clamp-2 break-words ${broken ? 'text-destructive' : ''}`} title={job.lastError}>
              {job.lastError}
            </div>
          )}
        </div>
      </div>

      {expanded && (
        <div className="job-history pb-1 pl-[1.917rem] pr-3 text-[0.8rem]">
          {coverage && !historyUnavailable && <div className="py-1 text-muted-foreground">{coverage}</div>}
          {!runs.length && (!coverage || historyUnavailable) && (
            <div className="flex min-h-[var(--row-unit)] items-center text-muted-foreground">
              {historyUnavailable ? 'Run history is not available on this gateway.' : 'No run history yet.'}
            </div>
          )}
          {runs.slice(0, shown).map((r, i) => {
            const runPane: PaneState = isFailedCronStatus(r.status) ? 'error' : 'off';
            return (
              <div className="job-run" key={i}>
                <div className="flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 text-muted-foreground">
                  <Pane state={runPane} size="sm" />
                  <span className="min-w-0 flex-1 truncate font-mono tabular" title={fullTime(r.timestamp)}>
                    {r.timestamp ? relativeTime(r.timestamp) : 'unknown time'}
                  </span>
                  {r.duration !== undefined && (
                    <span className="shrink-0 font-mono tabular">{Math.round(r.duration / 1000)}s</span>
                  )}
                </div>
                <div className="pb-1 pl-[1.033rem]"><CronReceiptFacts run={r} /></div>
                {r.error && (
                  <div className="pb-1 pl-[1.033rem] break-words text-destructive" title={r.error}>{r.error}</div>
                )}
                {r.summary && (
                  <div className="line-clamp-2 pb-1 pl-[1.033rem] text-foreground/80">{r.summary.slice(0, 150)}{r.summary.length > 150 ? '…' : ''}</div>
                )}
              </div>
            );
          })}
          {runs.length > shown && (
            <button type="button" className="py-2 text-muted-foreground hover:text-foreground" onClick={() => setShown(n => n + 20)}>
              Show earlier runs ({runs.length - shown} more)
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface CronsTabProps {
  /** The panel's one `useCrons` instance, which its tab badge reads too. */
  crons: CronsState;
  /** Expand and scroll to this cron row when it changes (the tab was opened from outside). */
  focusCronId?: string | null;
  /** Changes with each request, so asking for the same cron again expands and scrolls to it again. */
  focusNonce?: number;
  /** Opens a cron's model and effort in the Models view. */
  onOpenModels?: (cronId: string) => void;
}

/** Workspace tab listing cron jobs with create/edit/delete/toggle controls. */
export function CronsTab({ crons, focusCronId = null, focusNonce, onOpenModels }: CronsTabProps) {
  const { jobs, isLoading, error, fetchJobs, toggleJob, runJob, fetchRuns, addJob, updateJob, deleteJob, unavailable } = crons;
  const { refreshSessions } = useSessionContext();
  const canAdd = !useGatewayLacks('cron.add');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<'create' | 'edit'>('create');
  const [editingJob, setEditingJob] = useState<CronJob | null>(null);
  // A filtered row may unmount and return. Keep the receipt here so clearing
  // the filter never reopens an old run or fetches its history a second time.
  const consumed = useRef<{ id: string; nonce?: number } | null>(null);
  const consumeFocus = useCallback(() => {
    if (!focusCronId) return false;
    if (consumed.current?.id === focusCronId && consumed.current.nonce === focusNonce) return false;
    consumed.current = { id: focusCronId, nonce: focusNonce };
    return true;
  }, [focusCronId, focusNonce]);
  // A jump from the Desk must always reveal its target, even after a previous search.
  const [filter, setFilter] = useState({ nonce: focusNonce, text: '' });
  const search = filter.nonce === focusNonce ? filter.text : '';
  const query = search.trim().toLowerCase();
  const visibleJobs = useMemo(() => query
    ? jobs.filter(job => [cronTitle(job), job.name, humanSchedule(job), job.effectiveAgentId]
        .some(value => value?.toLowerCase().includes(query)))
    : jobs, [jobs, query]);

  const toolbarSummary = useMemo(() => {
    const enabledJobs = visibleJobs.filter((job) => job.enabled);
    const failedCount = enabledJobs.filter(isBroken).length;
    const nextJob = enabledJobs
      .filter((job) => job.nextRun)
      .sort((a, b) => new Date(a.nextRun as string).getTime() - new Date(b.nextRun as string).getTime())[0];

    const nextRelative = nextJob?.nextRun ? relativeUntil(nextJob.nextRun) : null;

    return {
      failedCount,
      enabledCount: enabledJobs.length,
      nextRelative,
    };
  }, [visibleJobs]);

  const handleAdd = useCallback(() => {
    setDialogMode('create');
    setEditingJob(null);
    setDialogOpen(true);
  }, []);

  const handleEdit = useCallback((job: CronJob) => {
    setDialogMode('edit');
    setEditingJob(job);
    setDialogOpen(true);
  }, []);

  const handleDialogSubmit = useCallback((changes: Record<string, unknown>, revision?: string) => (
    dialogMode === 'edit' && editingJob ? updateJob(editingJob.id, changes, revision) : addJob(changes)
  ), [dialogMode, editingJob, addJob, updateJob]);

  // Searching can unmount a row while its request is still in flight.
  const [starting, setStarting] = useState<Set<string>>(() => new Set());
  const handleRun = useCallback(async (id: string) => {
    if (starting.has(id)) return false;
    setStarting(prev => new Set(prev).add(id));
    try {
      const ok = await runJob(id);
      if (ok) await Promise.all([refreshSessions(), fetchJobs()]);
      return ok;
    } finally {
      setStarting(prev => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [starting, fetchJobs, refreshSessions, runJob]);

  if (unavailable) {
    return (
      <div className="h-full flex flex-col min-h-0">
        <GatewayUnavailable what="crons" />
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="ws-scroll flex-1 overflow-y-auto">
        <div className="ws-toolbar flex min-h-[var(--row-unit)] items-center gap-2 border-b border-border pl-3 pr-1">
          <WorkspaceFilter label="Search crons" value={search} onChange={text => setFilter({ nonce: focusNonce, text })} />
          {canAdd && (
            <button
              type="button"
              onClick={handleAdd}
              aria-label="Add cron job"
              title="Add cron job"
              className="shell-chip ws-new"
            >
              <Plus size={14} />
              <span>New</span>
            </button>
          )}
          <button
            type="button"
            onClick={fetchJobs}
            disabled={isLoading}
            aria-label="Refresh crons"
            title="Refresh crons"
            className="shell-icon-button shrink-0 disabled:opacity-60"
          >
            <RefreshCw size={14} className={isLoading ? 'animate-spin' : undefined} />
          </button>
        </div>

        <div aria-live="polite" aria-atomic="true">
          {error && (
            <div className="ws-cron-notice px-3 py-2">
              <div role="alert" className="cockpit-note" data-tone="danger">{error}</div>
            </div>
          )}
        </div>

        {isLoading && !jobs.length && !error && (
          <LoadingStatus label="Loading crons…" />
        )}

        {!isLoading && !jobs.length && !error && (
          <div className="ws-empty space-y-1 px-3 py-4 text-center">
            <div className="text-[0.867rem] font-medium text-foreground">No scheduled tasks yet</div>
            <p className="text-[0.8rem] leading-relaxed text-muted-foreground">
              Create one to schedule a private task or a main-thread reminder.
            </p>
          </div>
        )}

        {visibleJobs.length > 0 && (
          <div className="job-summary">
            <span>{toolbarSummary.enabledCount} enabled</span>
            {toolbarSummary.failedCount > 0 && <span className="text-destructive">{toolbarSummary.failedCount} failed</span>}
            {toolbarSummary.nextRelative && <span className="job-next">Next {toolbarSummary.nextRelative}</span>}
          </div>
        )}
        {jobs.length > 0 && !visibleJobs.length && <p role="status" className="ws-empty">No matching crons</p>}
        {visibleJobs.map(job => {
        return (
          <CronRow
            key={job.id}
            job={job}
            starting={starting.has(job.id)}
            consumeFocus={job.id === focusCronId ? consumeFocus : undefined}
            onToggle={toggleJob}
            onRun={handleRun}
            onDelete={deleteJob}
            onEdit={handleEdit}
            onFetchRuns={fetchRuns}
            onOpenModels={onOpenModels}
          />
        );
        })}
      </div>

      <CronDialog
        key={`${dialogMode}-${editingJob?.id ?? 'new'}`}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSubmit={handleDialogSubmit}
        mode={dialogMode}
        initialData={editingJob}
      />
    </div>
  );
}
