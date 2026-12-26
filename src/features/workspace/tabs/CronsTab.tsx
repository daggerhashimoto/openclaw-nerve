/**
 * The Crons panel: a day with one lane per cron, one cron's page, and the form for a new or an old one.
 *
 * This holds what the three share: whose crons show, the search, the day, the runs of that day, and
 * what a press does. How a run or a schedule reads is in ../crons and ../schedule, and what a save may
 * send in ../cronForm.
 */

import '../crons/crons.css';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { useSessionContext } from '@/contexts/SessionContext';
import type { SourceStatus } from '@/features/attention/types';
import { useStableOrder } from '@/features/attention/useStableOrder';
import { useAgents, type KnownAgent } from '@/features/sessions/useAgents';
import { useMinute } from '@/hooks/useMinute';
import { useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { formatClock, formatDay } from '@/lib/timeWords';
import { getSessionKey } from '@/types';
import { agentOfJob, agentOfSessionKey, cronChanges, rebaseCronForm } from '../cronForm';
import { cronTitle } from '../cronTitle';
import { cronRunsUrl, type CronJob, type CronsState } from '../hooks/useCrons';
import { useCronRuns } from '../hooks/useCronRuns';
import { useServerZone } from '../hooks/useServerZone';
import {
  AgentKeys, PANEL_WORDS, PanelBar, PanelLead, PanelPages, PanelPart, PanelScroll, PanelSearch, useChanges, usePanel, usePanelLoad, usePanelPage,
} from '../panel';
import { openPageOf } from '../panel/panelPages';
import { dayRange, firstRunsSentence, readerTimeZone, runDay, scheduleOfJob, scheduleOnTwoClocks } from '../schedule';
import { draftOf, formOfDraft, newDraft, type CronDraft, type Starter } from '../crons/cronDraft';
import { draftFor, keepDraft, setSaving, useKeptDraft } from '../crons/cronDrafts';
import { placeInDay, scaleHours } from '../crons/cronDay';
import { CronFormPage } from '../crons/CronFormPage';
import { CronPage } from '../crons/CronPage';
import { CronRow, type RunsRead, type ShownDay } from '../crons/CronRow';
import { cronStanding, headline, matchesSearch, scheduleLine, untilInWords } from '../crons/cronWords';
import { nextRunOf } from '../crons/upNext';

/** The arrows go this many days back and ahead. */
const DAYS = 7;

/** Pages of this tab that are forms: `new`, `new:brief` from a starter, `edit:<id>`. Any other is a cron. */
const NEW = 'new';
const EDIT = 'edit:';
const isForm = (page: string) => page === NEW || page.startsWith(`${NEW}:`) || page.startsWith(EDIT);

const STARTERS: { id: string; name: string; when: string; does: string; use: Starter }[] = [
  { id: 'brief', name: 'Morning brief', when: 'Weekdays at 08:00', does: 'Write the morning brief. Keep it under 200 words.', use: { name: 'Morning brief', message: 'Write the morning brief. Keep it under 200 words.' } },
  { id: 'triage', name: 'Inbox triage', when: 'Every 30 minutes', does: 'Sort the new mail. Flag anything from a customer.', use: { name: 'Inbox triage', message: 'Sort the new mail. Flag anything from a customer.', when: 'every', count: '30', unit: 'minute' } },
  { id: 'reminder', name: 'A reminder', when: 'Once', does: "A line in an agent's main chat, when the time comes.", use: { payloadKind: 'systemEvent', when: 'once' } },
];

/** What to say when the operator and somebody else both changed the same part of a cron. */
function clashNotice(parts: string[]): string {
  const [verb, pronoun] = parts.length === 1 ? ['was', 'it'] : ['were', 'them'];
  return `The ${parts.join(' and the ')} ${verb} changed somewhere else while this was open. Save again to replace ${pronoun} with yours, or cancel to keep ${pronoun}.`;
}

/** What to say when somebody else took away the part of a cron that the operator changed. */
function goneNotice(parts: string[]): string {
  return `Somewhere else this cron was made into one without the ${parts.join(' and the ')} you changed, so ${parts.length > 1 ? 'those changes are' : 'that change is'} not saved. This is the cron as it is now.`;
}

/** "First run at 14:00, in 3 hours 34 minutes." */
function createdWords(at: number, once: boolean, zone: string): string {
  const now = Date.now();
  return firstRunsSentence([at], now, zone, untilInWords(at, now), once);
}

/** Off, or without a time, comes last. */
const byNextRun = (a: CronJob, b: CronJob) => Number(b.enabled) - Number(a.enabled) || (nextRunOf(a) ?? Infinity) - (nextRunOf(b) ?? Infinity) || 0;

interface CronsTabProps {
  /** The panel's one `useCrons` instance, which its tab's lamp reads too. */
  crons: CronsState;
  /** Opens a chat beside the panel: the one of a run. */
  onOpenSession?: (sessionKey: string) => void;
  /** Opens a cron's model and effort under Models in Settings. */
  onOpenModels?: (cronId: string) => void;
}

export function CronsTab({ crons, onOpenSession, onOpenModels }: CronsTabProps) {
  const { jobs, loaded, loadError, unavailable, started, fetchJobs, toggleJob, runJob, fetchRuns, addJob, updateJob, deleteJob } = crons;
  const { active, lost, tell, request } = usePanel();
  const { sessions, defaultSessionKey, currentSession, refreshSessions } = useSessionContext();
  const changes = useChanges();
  const agents = useAgents();
  const now = useMinute();
  const zone = readerTimeZone();
  const serverZone = useServerZone();
  const canAdd = !useGatewayLacks('cron.add');
  const canAsk = active && lost.since === null;

  // ── Whose crons, and which ──
  const defaultId = agentOfSessionKey(defaultSessionKey) ?? agents[0]?.id;
  const defaultAgent = agents.find(({ id }) => id === defaultId);
  const agentOf = useMemo(() => {
    const known = new Map(agents.map((agent) => [agent.id, agent]));
    const strangers = new Map<string, KnownAgent>();
    return (job: CronJob): KnownAgent => {
      const id = agentOfJob(job) ?? defaultId ?? '';
      const agent = known.get(id) ?? strangers.get(id);
      if (agent) return agent;
      // The gateway runs it as an agent that no list names
      const stranger = { id, name: id || 'The agent', letters: (id || '?').charAt(0).toUpperCase() };
      strangers.set(id, stranger);
      return stranger;
    };
  }, [agents, defaultId]);
  const [search, setSearch] = useState('');
  const [who, setWho] = useState<string | null>(null);
  const withCrons = useMemo(() => {
    if (jobs.length === 0) return agents;
    const ids = new Map(jobs.map((job) => { const agent = agentOf(job); return [agent.id, agent] as const; }));
    return [...agents.filter(({ id }) => ids.has(id)), ...[...ids.values()].filter(({ id }) => !agents.some((agent) => agent.id === id))];
  }, [agents, agentOf, jobs]);
  const picked = who !== null && withCrons.some(({ id }) => id === who) ? who : null;
  const query = search.trim();
  const visible = useMemo(() => jobs
    .filter((job) => {
      const agent = agentOf(job);
      if (picked !== null && agent.id !== picked) return false;
      if (!query) return true;
      const schedule = scheduleOfJob(job);
      return matchesSearch(query, [
        cronTitle(job), job.name, agent.name, agent.id, scheduleLine(job, { now, serverZone, zone }),
        schedule ? scheduleOnTwoClocks(schedule, now, serverZone, zone).text : undefined,
      ]);
    })
    .sort(byNextRun), [jobs, agentOf, picked, query, now, serverZone, zone]);

  // Rows do not change places under the pointer or the focus when a run ends and a cron is due later
  const [held, setHeld] = useState(0);
  const rows = useMemo(() => visible.map((job) => ({ key: job.id, job })), [visible]);
  const sorted = held > 0 ? `held:${held}:${query}:${picked}` : rows.map(({ key }) => key).join('\n');
  const { items } = useStableOrder(rows, sorted);
  const holds = useRef(0);
  const hold = () => { if (held === 0) { holds.current += 1; setHeld(holds.current); } };
  const letGo = () => setHeld(0);

  // ── The day and its runs ──
  const [shift, setShift] = useState(0);
  const range = useMemo(() => dayRange(now, zone, shift), [now, zone, shift]);
  const today = shift === 0;
  const day = useMemo<ShownDay>(() => ({ start: range.start, end: range.end, now: today ? placeInDay(now, zone) : null }), [range.start, range.end, today, now, zone]);
  const cronsStatus = useMemo<SourceStatus>(() => (loaded ? { state: 'live', checkedAt: 0 } : { state: 'loading' }), [loaded]);
  const midnight = dayRange(now, zone).start;
  const readFrom = Math.min(range.start, midnight);
  const history = useCronRuns({ active: canAsk, crons: jobs, cronsStatus, dayStart: readFrom });
  const lacksRuns = useGatewayLacks('cron.runs');
  const refusesRuns = useGatewayRouteUnsupported(cronRunsUrl(jobs[0]?.id ?? ''));
  const noHistory = lacksRuns || (jobs.length > 0 && refusesRuns);
  const readOf = (id: string): RunsRead => {
    // Nothing has run yet on a day to come
    if (shift > 0) return 'yes';
    return history.unreadJobs.has(id) ? 'no' : history.partialJobs.has(id) && !noHistory ? 'partly' : 'yes';
  };

  // ── Pages ──
  const standsFailed = (job: CronJob) => cronStanding(job, { runs: history.runs[job.id], agent: '', now }).state === 'error';
  const page = usePanelPage((items.find(({ job }) => standsFailed(job)) ?? items[0])?.job.id ?? null);
  const { id: pageId, open: openPage, close: closePage } = page;
  const jobOf = (id: string) => jobs.find((job) => job.id === id);
  // A page lies over the list, and nobody hears the pointer leave that
  const openRow = useCallback<typeof openPage>((id, event) => { setHeld(0); openPage(id, event); }, [openPage]);

  // What another part of the app asks for shows, also after a search: a cron's page, a new one, or the list.
  // Each request is handed over once.
  const done = useRef<number>(undefined);
  useEffect(() => {
    if (!request || done.current === request.nonce) return;
    done.current = request.nonce;
    setSearch('');
    setWho(null);
    if (request.cronId) openPage(request.cronId);
    else closePage();
  }, [request, openPage, closePage]);

  // A cron that is gone has no page. It may only be newer than the list, so that is read once more first.
  const missing = loaded && canAsk && pageId !== null
    && (isForm(pageId) ? pageId.startsWith(EDIT) && draftFor(pageId) === null && !jobOf(pageId.slice(EDIT.length)) : !jobOf(pageId)) ? pageId : null;
  const [lookedFor, setLookedFor] = useState<string | null>(null);
  useEffect(() => {
    if (missing === null) return;
    if (lookedFor !== missing) void fetchJobs().then(() => setLookedFor(missing));
    else if (loadError === null) closePage();
  }, [missing, lookedFor, loadError, fetchJobs, closePage]);

  // ── What a press does ──
  const [starting, setStarting] = useState<ReadonlySet<string>>(() => new Set());
  const inFlight = useRef(new Set<string>());
  const running = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => { running.current = new Set(jobs.filter((job) => job.running).map(({ id }) => id)); }, [jobs]);
  const run = useCallback(async (id: string) => {
    if (running.current.has(id) || inFlight.current.has(id)) {
      tell({ text: 'This job is already running.' });
      return;
    }
    inFlight.current.add(id);
    setStarting(new Set(inFlight.current));
    try {
      const ok = await runJob(id, (reason) => tell({ text: reason }));
      if (ok) await Promise.all([refreshSessions(), fetchJobs()]);
    } finally {
      inFlight.current.delete(id);
      setStarting(new Set(inFlight.current));
    }
  }, [runJob, refreshSessions, fetchJobs, tell]);
  const onRun = useCallback((id: string) => { void run(id); }, [run]);
  const onToggle = useCallback((id: string, enabled: boolean) => {
    void toggleJob(id, enabled, (reason) => tell({ text: reason }));
  }, [toggleJob, tell]);
  const remove = async (job: CronJob) => {
    if (!await deleteJob(job.id, (reason) => tell({ text: reason }))) return;
    keepDraft(EDIT + job.id, null);
    if (openPageOf('crons') === job.id) closePage();
    tell({ text: `${cronTitle(job)} deleted.` });
  };

  /** Sends a form. What goes wrong is said in it, and what was typed stays. */
  const save = async (formId: string, typed: CronDraft) => {
    let draft = { ...typed, notice: '' };
    const stop = (notice: string) => keepDraft(formId, { ...draft, tried: true, notice });
    const leave = (id: string | undefined) => {
      const inView = openPageOf('crons') === formId;
      keepDraft(formId, null);
      if (!inView) return;
      if (id) openPage(id);
      else closePage();
    };
    setSaving(formId, true);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const { opened } = draft;
        const built = cronChanges(opened, formOfDraft(draft));
        if ('error' in built) return stop(built.error);
        const { changes: sent } = built;
        if (opened && Object.keys(sent).length === 0) return leave(opened.id);

        if (!opened) {
          // The default agent gets it in the gateway's default chat. While that is not known, the choice is the gateway's.
          const usual = !draft.agent || draft.agent === agentOfSessionKey(defaultSessionKey);
          const result = await addJob({ ...sent, enabled: true, ...(usual && defaultSessionKey ? { sessionKey: defaultSessionKey } : {}) });
          if (draftFor(formId) === null) return;
          if (!result.ok) return stop(result.error || 'The gateway did not take it.');
          leave(result.job?.id);
          const next = result.job && nextRunOf(result.job);
          tell({ text: next === undefined ? 'Created.' : `Created. ${createdWords(next, draft.when === 'once', zone)}` });
          return;
        }

        const result = await updateJob(opened.id, sent, opened.configRevision);
        // Cancel was pressed meanwhile
        if (draftFor(formId) === null) return;
        if (result.ok) return leave(opened.id);
        if (!result.latest) return stop(result.error || 'The gateway did not take it.');
        // Somebody changed the cron meanwhile. What the operator changed goes on top of it, unless both changed the same part.
        const rebased = rebaseCronForm(opened, result.latest, formOfDraft(draft));
        draft = draftOf(result.latest, Date.now(), rebased.form);
        keepDraft(formId, draft);
        const clash = rebased.clashes.length > 0 ? [clashNotice(rebased.clashes)] : [];
        if (rebased.gone.length > 0) return stop([goneNotice(rebased.gone), ...clash].join(' '));
        if (clash.length > 0) return stop(clash[0]);
        if (attempt > 0) return stop('This cron keeps changing. Try again in a moment.');
      }
    } finally {
      setSaving(formId, false);
    }
  };
  // ── What shows ──
  const load = usePanelLoad({ words: PANEL_WORDS.crons, offered: !unavailable, known: loaded, error: loadError, retry: () => void fetchJobs() });
  const lead = query ? null : headline(jobs, { started, now });
  const nothing = jobs.length === 0;

  const list = (
    <>
      {load.bar && (
        <PanelBar>
          <AgentKeys all label="Whose crons to show" agents={withCrons} picked={picked} onPick={setWho} />
          <PanelSearch label="Search crons" value={search} onChange={setSearch} />
          {canAdd && <Button {...changes} size="row" data-row={NEW} onClick={(event) => openPage(NEW, event)}><Plus aria-hidden="true" />New cron</Button>}
        </PanelBar>
      )}
      <PanelScroll className="crons">
        {nothing
          ? <PanelLead load={load} title="Nothing runs by itself yet" note="A cron gives an agent a task on a schedule, or posts a reminder." />
          : items.length === 0
            ? <PanelLead load={load} title="No cron matches" note="Try the name of a cron, an agent or a day." />
            : <PanelLead
                load={load}
                title={lead?.running ? <span className="cron-running-count type-small text-live-text">{lead.title}</span> : lead?.title}
                note={lead?.running ? (
                  <>
                    <span role="list" aria-label="Running crons" className="cron-running-list">
                      {lead.running.map((job) => <span role="listitem" key={job.id}>{cronTitle(job)}</span>)}
                    </span>
                    {lead.note}
                  </>
                ) : lead?.note}
              />}
        {load.readable && nothing && canAdd && load.state === 'ready' && (
          <PanelPart name="Start with">
            <div className="cron-starters">
              {STARTERS.map(({ id, name, when, does, use }) => (
                <button
                  key={id}
                  type="button"
                  {...changes}
                  className="cron-starter surface-plate"
                  data-lift="near"
                  data-row={`${NEW}:${id}`}
                  onClick={(event) => {
                    // One that was begun goes on
                    if (!draftFor(`${NEW}:${id}`)) keepDraft(`${NEW}:${id}`, newDraft(Date.now(), use));
                    openPage(`${NEW}:${id}`, event);
                  }}
                >
                  <span className="type-card">{name}</span>
                  <span className="type-small">{when}</span>
                  <span className="type-small">{does}</span>
                </button>
              ))}
            </div>
          </PanelPart>
        )}
        {load.readable && items.length > 0 && (
          <>
            <div className="cron-row cron-scale panel-ground">
              <div className="cron-day">
                <ToolButton icon={ChevronLeft} label="The day before" disabled={shift <= -DAYS} onClick={() => setShift(shift - 1)} />
                <button type="button" className="cron-date type-text text-heading" aria-label={`Showing ${formatDay(range.start, now)}`} title="Back to today" onClick={() => setShift(0)}>
                  {today ? 'Today' : shift === -1 ? 'Yesterday' : shift === 1 ? 'Tomorrow' : runDay(range.start, now, zone)}
                </button>
                <ToolButton icon={ChevronRight} label="The day after" disabled={shift >= DAYS} onClick={() => setShift(shift + 1)} />
              </div>
              <div className="cron-hours type-mono" aria-hidden="true">
                {scaleHours(day.now).map(({ hour, at, far }) => (
                  <span key={hour} data-end={at === 0 ? 'first' : at === 48 ? 'last' : undefined} style={{ '--at': at, '--far': far } as CSSProperties}>{hour}</span>
                ))}
                {day.now !== null && <span data-now="" style={{ '--at': day.now.toFixed(2) } as CSSProperties}>{formatClock(now)}</span>}
              </div>
            </div>
            <div
              onPointerEnter={hold}
              onPointerMove={hold}
              onPointerLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) letGo(); }}
              onFocus={hold}
              onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(':hover')) letGo(); }}
            >
              {items.map(({ job }) => (
                <CronRow
                  key={job.id}
                  job={job}
                  agent={agentOf(job)}
                  day={day}
                  now={now}
                  zone={zone}
                  serverZone={serverZone}
                  runs={history.runs[job.id]}
                  read={readOf(job.id)}
                  started={started[job.id]}
                  starting={starting.has(job.id)}
                  picked={page.shown === job.id || page.shown === EDIT + job.id}
                  onOpen={openRow}
                  onRun={onRun}
                  onToggle={onToggle}
                />
              ))}
            </div>
            {noHistory && <p className="type-small px-[var(--panel-side)] pt-[1.0667rem]">Run history is not available on this gateway.</p>}
          </>
        )}
      </PanelScroll>
    </>
  );

  return (
    <PanelPages page={page} list={list}>
      {(id) => {
        if (isForm(id)) {
          const job = id.startsWith(EDIT) ? jobOf(id.slice(EDIT.length)) : undefined;
          if (id.startsWith(EDIT) && !job && draftFor(id) === null) return null;
          return (
            <Form
              key={id}
              formId={id}
              job={job}
              agents={agents}
              defaultAgent={defaultAgent}
              sessionOfAgent={(agent) => sessions.find((session) => getSessionKey(session) === `agent:${agent}:main`)}
              now={now}
              zone={zone}
              serverZone={serverZone}
              onSave={(draft) => void save(id, draft)}
              onBack={() => { if (id.startsWith(EDIT)) openPage(id.slice(EDIT.length)); else closePage(); }}
            />
          );
        }
        const job = jobOf(id);
        if (!job) return null;
        return (
          <CronPage
            job={job}
            agent={agentOf(job)}
            now={now}
            zone={zone}
            serverZone={serverZone}
            started={started[job.id]}
            starting={starting.has(job.id)}
            chatOffersRun={currentSession.includes(`:cron:${job.id}`) && standsFailed(job)}
            fetchRuns={fetchRuns}
            onBack={closePage}
            onEdit={() => openPage(EDIT + job.id)}
            onRun={onRun}
            onToggle={onToggle}
            onDelete={(gone) => void remove(gone)}
            onOpenChat={onOpenSession}
            onOpenModels={onOpenModels}
          />
        );
      }}
    </PanelPages>
  );
}

type FormProps = Omit<Parameters<typeof CronFormPage>[0], 'draft' | 'on' | 'onChange' | 'onSave' | 'onCancel' | 'onLeave'> & {
  job: CronJob | undefined;
  onSave: (draft: CronDraft) => void;
  onBack: () => void;
};

/** A form with its draft. Until something is typed there is none, and the form follows the cron. */
function Form({ job, onSave, onBack, ...rest }: FormProps) {
  const { formId } = rest;
  const kept = useKeptDraft(formId);
  const [opened] = useState(() => job);
  const [openedAt] = useState(() => Date.now());
  const fresh = useMemo(() => (opened ? draftOf(opened, openedAt) : newDraft(openedAt)), [opened, openedAt]);
  const draft = kept ?? fresh;
  return (
    <CronFormPage
      {...rest}
      draft={draft}
      // Its switch stands beside the form in a wide panel
      on={(job ?? draft.opened)?.enabled ?? true}
      onChange={(next) => keepDraft(formId, next)}
      onSave={() => { keepDraft(formId, draft); onSave(draft); }}
      onCancel={() => { keepDraft(formId, null); onBack(); }}
      onLeave={onBack}
    />
  );
}
