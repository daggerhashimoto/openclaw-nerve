/**
 * The Attention normalizer: turns tasks, proposals, crons and sessions into a
 * ranked brief. Pure: every time comes from `input.now`.
 */

import type { KanbanTask, TaskActor, TaskPriority } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { isFailedCronStatus, isOkCronStatus } from '@/features/workspace/cronStatus';
import { cronTitle } from '@/features/workspace/cronTitle';
import { getSessionAgentId, isCronRunSessionKey, isCronSessionKey, isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';
import { lastRunEnd, runStart } from '@/lib/paneState';
import { getSessionKey, type Session } from '@/types';
import { cronLatestState, isChatSession, newestNote, prMentions, startOfWorkingDay } from './today/buildDay';
import type { ExecApproval } from './execApprovals';
import { cronFailureKey, isoToMs, sessionActivity, sessionFailureKey, wasSeen } from './failureKeys';
import { sessionDisplayName, taskOfSession } from './sessionNames';
import { isSessionWorking } from './buildAgents';
import type {
  AttentionBrief,
  AttentionInput,
  AttentionItem,
  AttentionSource,
  AttentionSources,
  EvidenceLink,
  SourceStatus,
} from './types';

export const GONE_QUIET_MS = 3 * 3600_000;
export const FAILURE_WINDOW_MS = 7 * 86_400_000;
export const FIRST_RUN_WINDOW_MS = 86_400_000;

const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 0, high: 1, normal: 2, low: 3 };
const OFF: SourceStatus = { state: 'off' };
const FAILED_TASK_STATUSES = new Set(['backlog', 'todo']);
const CLOSED_TASK_STATUSES = new Set(['done', 'cancelled']);
// Fields the server applies from an update proposal.
const UPDATE_FIELDS = ['title', 'description', 'status', 'priority', 'assignee', 'labels', 'result'];

/** Deadline first (overdue, then upcoming, then none), then priority, then oldest first. */
export function rankItems(items: AttentionItem[], now: number): AttentionItem[] {
  const tier = (item: AttentionItem) => {
    if (item.deadline === undefined) return 2;
    return item.deadline < now ? 0 : 1;
  };
  return [...items].sort((a, b) => (
    tier(a) - tier(b)
    || (a.deadline ?? 0) - (b.deadline ?? 0)
    || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    || a.updatedAt - b.updatedAt
    || a.key.localeCompare(b.key)
  ));
}

function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PRIORITY_RANK, value);
}

function agentIdOf(actor?: TaskActor | string): string | undefined {
  return actor?.startsWith('agent:') ? actor.slice('agent:'.length) : undefined;
}

/** Pull request links a task's result and notes carry; bare `#123` without a link is left out. */
function taskLinks(task: KanbanTask): EvidenceLink[] | undefined {
  const texts = [task.result ?? '', ...(task.feedback ?? []).map((note) => note?.note ?? '')].join('\n');
  const links = prMentions(texts)
    .filter((mention) => mention.href)
    .map((mention) => ({ label: `PR #${mention.number}`, href: mention.href! }));
  return links.length > 0 ? links : undefined;
}

const CHECKS_RE = /\b(?:checks?|ci)\b[^.\n]{0,40}?\b(pass(?:ed|ing|es)?|green|fail(?:ed|ing|s)?|red)\b/i;
const COUNT_RE = /\b(\d+)\s+(tests?|files?|commits?|cards?|issues?|errors?|warnings?|jobs?)\b(?:\s+(passed|passing|failed|failing|changed|fixed|merged))?/i;

/**
 * One measure a decision's text carries, for a mono line: a pull request, the checks, or a count.
 * The first that the text names, in that order; none when it names none.
 */
export function measureOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const pr = prMentions(text)[0];
  if (pr) return `PR #${pr.number}`;
  const checks = CHECKS_RE.exec(text);
  if (checks) return /^(pass|green)/i.test(checks[1]) ? 'checks passing' : 'checks failing';
  const count = COUNT_RE.exec(text);
  if (count) return [count[1], count[2].toLowerCase(), count[3]?.toLowerCase()].filter(Boolean).join(' ');
  return undefined;
}

const FIELD_WORDS: Record<string, string> = {
  title: 'Title',
  status: 'Status',
  priority: 'Priority',
  assignee: 'Assignee',
  labels: 'Labels',
};

function valueWords(field: string, value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(', ') : 'none';
  if (value === undefined || value === null || value === '') return 'none';
  const text = String(value);
  if (field === 'assignee') return text.startsWith('agent:') ? text.slice('agent:'.length) : text;
  if (field === 'status') return text.replace(/-/g, ' ');
  if (field === 'title') return `"${text}"`;
  return text;
}

/** An update proposal's changes against the task as it stands: "Priority high to critical". */
function proposalChanges(payload: Record<string, unknown>, target: KanbanTask | undefined): string[] {
  const out: string[] = [];
  for (const field of Object.keys(FIELD_WORDS)) {
    if (!(field in payload)) continue;
    const after = payload[field];
    const before = target ? (target as unknown as Record<string, unknown>)[field] : undefined;
    if (target && JSON.stringify(before) === JSON.stringify(after)) continue;
    out.push(target
      ? `${FIELD_WORDS[field]} ${valueWords(field, before)} to ${valueWords(field, after)}`
      : `${FIELD_WORDS[field]} to ${valueWords(field, after)}`);
  }
  return out;
}

/** An errored source still contributes the data the hook kept, shown as stale; only off does not. */
/**
 * When the cron run now going was due: its job's next run time, once that has passed. The gateway
 * moves that time on only when the run ends, and gives a cron's session no start of its own: the
 * session is reused from run to run, and its `updatedAt` can be days old.
 */
function cronRunDue(key: string, crons: CronJob[], now: number): number | undefined {
  const jobId = key.split(':')[3];
  const job = crons.find((candidate) => candidate.id === jobId || candidate.sessionKey === key);
  if (!job?.enabled) return undefined;
  const due = isoToMs(job.nextRun);
  return due !== undefined && due <= now ? due : undefined;
}

/**
 * When the cron run now going began, as far as it is known. A time counts only if no run of the
 * session ended at or after it: the session list or the cron list can be a read behind, still
 * holding the run before (its start and end, or its due time), while a new run is already live.
 */
function cronRunSince(session: Session, key: string, input: AttentionInput, liveSince: number | undefined): number | undefined {
  const due = cronRunDue(key, input.crons, input.now);
  return runStart(session) ?? runStart({ startedAt: due, endedAt: session.endedAt }) ?? liveSince;
}

function contributes(status: SourceStatus): boolean {
  return status.state !== 'off';
}

function freshnessOf(status: SourceStatus): AttentionItem['freshness'] {
  return status.state === 'live' ? 'live' : 'stale';
}

function taskItems(input: AttentionInput, sessionsByKey: Map<string, Session>): AttentionItem[] {
  const { now, sources } = input;
  const freshness = freshnessOf(sources.tasks);
  const since = sinceOf(input);
  const items: AttentionItem[] = [];

  for (const task of input.tasks) {
    const run = task.run;
    const linkedKey = run ? run.childSessionKey ?? run.sessionKey : undefined;
    const base = {
      source: 'tasks' as const,
      sourceId: task.id,
      title: task.title,
      // Without an assignee, the agent whose session ran it.
      ownerId: agentIdOf(task.assignee) ?? (linkedKey ? getSessionAgentId(linkedKey) ?? undefined : undefined),
      deadline: task.dueAt,
      priority: task.priority,
      freshness,
      open: { type: 'task' as const, id: task.id },
    };

    if (task.status === 'review') {
      // A run that Nerve starts fills the result. An agent that moves its own card reports in a note.
      const result = task.result?.trim() || undefined;
      const note = result ? undefined : newestNote(task, true);
      const evidence = result ?? note?.note.trim();
      items.push({
        ...base,
        key: `tasks:${task.id}:review`,
        kind: 'review',
        section: 'decide',
        updatedAt: task.reviewAt ?? task.resultAt ?? run?.endedAt ?? task.updatedAt,
        detail: {
          result: task.result,
          evidence,
          ...(note ? { note: { by: agentIdOf(note.by) ?? note.by, at: note.at } } : {}),
          measure: measureOf(evidence),
          runStatus: run?.status,
          runEndedAt: run?.endedAt,
          error: run?.status === 'aborted' ? run.error : undefined,
          sessionKey: linkedKey,
          links: taskLinks(task),
          reviewAt: task.reviewAt,
          version: task.version,
        },
      });
      continue;
    }
    if (!run) continue;

    // An aborted run carries an error only when the gateway did not confirm that its agent stopped.
    if (run.status === 'error' || (run.status === 'aborted' && run.error)) {
      const endedAt = run.endedAt ?? task.updatedAt;
      if (FAILED_TASK_STATUSES.has(task.status) && now - endedAt <= FAILURE_WINDOW_MS) {
        items.push({
          ...base,
          key: `tasks:${task.id}:task-failed:${run.startedAt}`,
          kind: 'task-failed',
          section: 'blocked',
          updatedAt: endedAt,
          detail: {
            runStatus: run.status, runEndedAt: run.endedAt, sessionKey: linkedKey, error: run.error,
            version: task.version, resultRunKey: run.resultUnavailable ? run.sessionKey : undefined,
          },
        });
      }
      continue;
    }

    if (run.status === 'running') {
      if (CLOSED_TASK_STATUSES.has(task.status)) continue;
      // When the linked session has already failed, never count the crashed run as a live working
      // slot. If the session is listed, sessionItems emits the single session-failed item; if an
      // error event arrived before the session appeared in the list, surface it here as task-failed
      // so the failure stays visible without leaving the Desk all-clear.
      if (linkedKey && isLinkedSessionFailed(linkedKey, sessionsByKey, input)) {
        if (!sessionsByKey.has(linkedKey)) {
          const failedAt = input.agentStatus[linkedKey]?.since ?? run.endedAt ?? task.updatedAt;
          if (now - failedAt <= FAILURE_WINDOW_MS) {
            items.push({
              ...base,
              key: `sessions:${linkedKey}:session-failed:${run.startedAt}`,
              kind: 'session-failed',
              section: 'blocked',
              updatedAt: failedAt,
              open: { type: 'session' as const, key: linkedKey },
              detail: { runStatus: 'error', runEndedAt: failedAt, sessionKey: linkedKey, error: run.error },
            });
          }
        }
        continue;
      }
      // Quiet time counts from this run's start, and only while session activity can be observed: over a
      // dropped line it stands as it was when the line went.
      const activity = Math.max(run.startedAt, sessionActivity(sessionsByKey.get(linkedKey ?? '')) ?? task.updatedAt);
      const observedAt = sources.sessions.state === 'live' ? now : sources.sessions.checkedAt;
      const quiet = observedAt !== undefined && observedAt - activity > GONE_QUIET_MS;
      items.push({
        ...base,
        // Each run is its own item, as for failed and finished runs: a Stop confirmed for one run
        // must never reach the next, and a new run is a new round.
        key: quiet ? `tasks:${task.id}:gone-quiet:${run.startedAt}` : `tasks:${task.id}:task-running:${run.startedAt}`,
        kind: quiet ? 'gone-quiet' : 'task-running',
        section: quiet ? 'blocked' : 'progress',
        updatedAt: quiet ? activity : run.startedAt,
        detail: { runStatus: run.status, expectedRunKey: run.sessionKey, sessionKey: linkedKey, ...(quiet ? { quietSince: activity } : {}) },
      });
      continue;
    }

    if (run.status === 'done' && run.endedAt !== undefined && run.endedAt > since
      && !CLOSED_TASK_STATUSES.has(task.status)) {
      items.push({
        ...base,
        key: `tasks:${task.id}:task-finished:${run.startedAt}`,
        kind: 'task-finished',
        section: 'finished',
        updatedAt: run.endedAt,
        detail: { result: task.result, runStatus: run.status, runEndedAt: run.endedAt, sessionKey: linkedKey, links: taskLinks(task) },
      });
    }
  }
  return items;
}

function proposalItem(proposal: KanbanProposal, tasks: KanbanTask[], status: SourceStatus): AttentionItem {
  const payload = proposal.payload;
  const payloadTitle = typeof payload.title === 'string' && payload.title ? payload.title : undefined;
  let title = payloadTitle ?? 'New task';
  let priority: TaskPriority = isTaskPriority(payload.priority) ? payload.priority : 'normal';
  let proposalChange: string | undefined;
  let changes: string[] | undefined;
  const description = typeof payload.description === 'string' && payload.description.trim() ? payload.description.trim() : undefined;

  if (proposal.type === 'update') {
    const target = tasks.find((t) => t.id === payload.id);
    title = target?.title ?? payloadTitle ?? 'Task update';
    // A proposal that changes priority ranks at the requested one
    if (!isTaskPriority(payload.priority)) priority = target?.priority ?? 'normal';
    const changed = UPDATE_FIELDS.filter((field) => field in payload);
    proposalChange = changed.length > 0 ? changed.join(', ') : undefined;
    const listed = proposalChanges(payload, target);
    changes = listed.length > 0 ? listed : undefined;
  }
  // A new task's description, or the description an update would write.
  const evidence = description ?? (typeof payload.result === 'string' && payload.result.trim() ? payload.result.trim() : undefined);

  return {
    key: `proposals:${proposal.id}:proposal`,
    source: 'proposals',
    sourceId: proposal.id,
    kind: 'proposal',
    section: 'decide',
    title,
    ownerId: agentIdOf(proposal.proposedBy),
    updatedAt: proposal.proposedAt,
    priority,
    freshness: freshnessOf(status),
    open: { type: 'proposal', id: proposal.id },
    detail: {
      proposedBy: proposal.proposedBy,
      proposalChange,
      ...(changes ? { changes } : {}),
      ...(evidence ? { evidence, measure: measureOf(evidence) } : {}),
    },
  };
}

/**
 * A failing cron while its latest run stands failed ({@link cronLatestState}), and a recovered one
 * when a failure since the last look was followed by a good run. Good runs are not listed.
 */
function cronItems(
  input: AttentionInput,
  since: number,
  now: number,
  status: SourceStatus,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const job of input.crons) {
    const latest = cronLatestState(job, input.cronRuns?.[job.id], now);
    if (!job.enabled && !latest.failing) continue;
    const { newest, runs, fromHistory: newestIsLater } = latest;
    const lastRun = isoToMs(job.lastRun);
    const nextRun = isoToMs(job.nextRun);
    const base = {
      source: 'crons' as const,
      sourceId: job.id,
      title: cronTitle(job),
      // The agent the job runs as owns its failures, so they light that agent's row.
      ...((job.effectiveAgentId ?? job.agentId) ? { ownerId: job.effectiveAgentId ?? job.agentId } : {}),
      priority: 'normal' as const,
      freshness: freshnessOf(status),
      open: { type: 'cron' as const, id: job.id },
    };

    if (latest.failing) {
      // The failure is named by when its run started: the job's lastRun, or the run's runAtMs when
      // the history has a newer run than the job says. The gateway gives both the same time, so the
      // key holds when the job catches up, and a new failure gets a new key even while it has not
      // (one already seen never hides the next). A history entry without runAtMs is timed by its
      // end, which would re-key the job's own last run, so it names the failure only when the job
      // has no run time. A job that failed with no run time anywhere keeps one stable key.
      const startedAt = newestIsLater && newest?.runAt !== undefined ? newest.runAt : lastRun ?? newest?.at;
      items.push({
        ...base,
        key: cronFailureKey(job.id, startedAt, job.lastRun),
        alsoSeenAs: namesInChats(job, input),
        kind: 'cron-failed',
        section: 'blocked',
        updatedAt: latest.at ?? now,
        deadline: nextRun,
        detail: { error: latest.error, nextRun },
      });
      continue;
    }
    if (!latest.ok || newest === undefined) continue;
    // The newest failure since the last look that a good run came after.
    const okAt = latest.at ?? newest.at;
    const failure = runs.find((entry) => isFailedCronStatus(entry.status) && entry.at > since && entry.at < okAt);
    if (!failure) continue;
    // Runs are newest first, so the last good run after the failure is the first to recover it.
    const recoveredAt = runs.filter((entry) => isOkCronStatus(entry.status) && entry.at > failure.at).at(-1)?.at ?? okAt;
    items.push({
      ...base,
      key: `crons:${job.id}:cron-recovered:${failure.at}`,
      kind: 'cron-recovered',
      section: 'finished',
      updatedAt: recoveredAt,
      detail: { error: failure.error, failedAt: failure.at, nextRun },
    });
  }
  return items;
}

/** Pending exec approvals: they hold an agent until the operator answers, so they rank first. */
function approvalItems(approvals: ExecApproval[], input: AttentionInput, status: SourceStatus): AttentionItem[] {
  const { now } = input;
  return approvals
    .filter((approval) => approval.expiresAt === undefined || approval.expiresAt > now)
    .map((approval) => ({
      key: `approvals:${approval.id}:approval`,
      source: 'approvals' as const,
      sourceId: approval.id,
      kind: 'approval' as const,
      section: 'decide' as const,
      title: (approval.preview ?? approval.command).split('\n')[0],
      ownerId: approval.agentId ?? (approval.sessionKey ? getSessionAgentId(approval.sessionKey) ?? undefined : undefined),
      updatedAt: approval.createdAt,
      deadline: approval.expiresAt,
      priority: 'high' as const,
      freshness: freshnessOf(status),
      open: approval.sessionKey ? { type: 'session' as const, key: approval.sessionKey } : null,
      detail: {
        sessionKey: approval.sessionKey,
        command: approval.command,
        commandPreview: approval.preview,
        sessionName: approval.sessionKey
          ? sessionDisplayName(approval.sessionKey, { tasks: input.tasks, crons: input.crons, sessions: input.sessions })
          : undefined,
        cwd: approval.cwd,
        host: approval.host,
        decisions: approval.decisions,
        warning: approval.warning,
        expiresAt: approval.expiresAt,
      },
    }));
}

/**
 * The failure a session's last run ended in ({@link lastRunEnd}), for any chat: the operator's own
 * and the runs agents start. It is kept as long as a failed task is, seven days or until it is
 * marked seen, so what fails in the night is there in the morning. Null when the last run did not
 * fail or is going again: the gateway keeps only the last end, so a later good run clears it.
 *
 * A cron's failure is its job's own item. Its session counts only when this page saw it fail, and
 * no longer than the working day: the job's next run has a session of its own and would not clear it.
 */
function runFailure(session: Session, input: AttentionInput): { at: number; startedAt?: number; error?: string } | null {
  const key = getSessionKey(session);
  const end = lastRunEnd(session, input.busyState, input.agentStatus);
  const at = end?.failed ? end.at ?? sessionActivity(session) : undefined;
  if (at === undefined) return null;
  if (isChatSession(key)) {
    if (input.now - at > FAILURE_WINDOW_MS) return null;
  } else if (input.agentStatus[key]?.status !== 'ERROR' || at < startOfWorkingDay(input.now)) return null;
  const error = session.lastRunError?.trim();
  return { at, startedAt: end?.startedAt, ...(error ? { error } : {}) };
}

/** A run and the session it used are stamped apart, by the time it takes to start one. */
const JOB_START_SLACK_MS = 60_000;

/**
 * This failure is a job's: the job runs in a chat of the agent instead of a session of its own, so
 * the chat's last run is the job's, and the job tells of it.
 */
function toldByJob(key: string, startedAt: number | undefined, input: AttentionInput): boolean {
  if (startedAt === undefined || !contributes(input.sources.crons)) return false;
  const agentId = getSessionAgentId(key);
  return input.crons.some((job) => isRunOf(job, agentId, startedAt) && cronLatestState(job, input.cronRuns?.[job.id], input.now).failing);
}

/** Whether what began then in a chat of the agent was this job's run. */
function isRunOf(job: CronJob, agentId: string | null | undefined, startedAt: number): boolean {
  const ranAt = isoToMs(job.lastRun);
  return ranAt !== undefined && Math.abs(startedAt - ranAt) < JOB_START_SLACK_MS
    && job.sessionTarget !== undefined && job.sessionTarget !== 'isolated' && (job.effectiveAgentId ?? job.agentId) === agentId;
}

/** The names a job's failed run has in the chats: its own, and the agent's when it ran there. */
function namesInChats(job: CronJob, input: AttentionInput): string[] {
  const ranAt = isoToMs(job.lastRun);
  return input.sessions.flatMap((session) => {
    const key = getSessionKey(session);
    const end = lastRunEnd(session, input.busyState, input.agentStatus);
    if (!end?.failed) return [];
    const { startedAt } = end;
    const [, , type, id] = key.split(':');
    // The chat of a cron is that cron's alone, also when another one began in the same minute
    const isIts = type === 'cron'
      ? id === job.id && (startedAt === undefined || ranAt === undefined || Math.abs(startedAt - ranAt) < JOB_START_SLACK_MS)
      : startedAt !== undefined && isRunOf(job, getSessionAgentId(key), startedAt);
    return isIts ? [sessionFailureKey(key, { at: end.at ?? sessionActivity(session), startedAt })] : [];
  });
}

function isLinkedSessionFailed(
  key: string,
  sessionsByKey: Map<string, Session>,
  input: AttentionInput,
): boolean {
  const session = sessionsByKey.get(key);
  return session ? runFailure(session, input) !== null : input.agentStatus[key]?.status === 'ERROR';
}

function sessionItems(input: AttentionInput, linkedKeys: ReadonlySet<string>): AttentionItem[] {
  const items: AttentionItem[] = [];
  const freshness = freshnessOf(input.sources.sessions);
  const tasksOn = contributes(input.sources.tasks);
  for (const session of input.sessions) {
    const key = getSessionKey(session);
    if (!key || linkedKeys.has(key)) continue;
    const granular = input.agentStatus[key];
    const base = {
      source: 'sessions' as const,
      sourceId: key,
      title: sessionDisplayName(key, { tasks: input.tasks, crons: input.crons, sessions: input.sessions }),
      ownerId: getSessionAgentId(key) ?? undefined,
      priority: 'normal' as const,
      freshness,
      open: { type: 'session' as const, key },
    };
    const failure = runFailure(session, input);
    if (failure && toldByJob(key, failure.startedAt, input)) continue;
    if (failure) {
      // A task's run speaks through its task: an older run is settled by the newer one the task
      // holds now, and a failed current run is the task's own failure, which has Retry.
      const task = tasksOn ? taskOfSession(key, session, input.tasks) : undefined;
      if (task) {
        const run = task.run;
        const current = run !== undefined && (run.sessionKey === key || run.childSessionKey === key);
        if (!current || (run.status === 'error' && FAILED_TASK_STATUSES.has(task.status))) continue;
      }
      items.push({
        ...base,
        key: sessionFailureKey(key, failure),
        kind: 'session-failed',
        section: 'blocked',
        updatedAt: failure.at,
        detail: { sessionKey: key, ...(failure.error ? { error: failure.error } : {}) },
      });
    } else if (!isTopLevelAgentSessionKey(key) && isSessionWorking(session, input.busyState, input.agentStatus)) {
      // An agent's main chat that works is already the agent's line; only its failure is listed.
      // A cron's run is timed by its own start or by when it was due, never by its session, whose
      // times belong to earlier runs ("10d" on a run that began a minute ago).
      const cron = isCronSessionKey(key) || isCronRunSessionKey(key);
      const cronSince = cron ? cronRunSince(session, key, input, granular?.since) : undefined;
      items.push({
        ...base,
        key: `sessions:${key}:session-running`,
        kind: 'session-running',
        section: 'progress',
        // The live status is timed by its current step, so it stands in only while the row has no start.
        updatedAt: cron
          ? cronSince ?? input.now
          : runStart(session) ?? granular?.since ?? sessionActivity(session) ?? input.now,
        detail: { sessionKey: key, ...(cron && cronSince === undefined ? { startUnknown: true } : {}) },
      });
    }
  }
  return items;
}

/**
 * Every source has answered live, so an empty board can say nothing needs the operator. A source
 * that is off (Tasks hidden, a gateway without exec approvals, a caller that reads no chat asks)
 * has nothing to hold back.
 */
export function sourcesAllLive(sources: AttentionSources): boolean {
  return (Object.keys(sources) as AttentionSource[]).every((s) => {
    const status = s === 'approvals' ? sources.approvals : s === 'asks' ? sources.asks : sources[s];
    return status === undefined ? (s === 'approvals' || s === 'asks') : status.state === 'live' || status.state === 'off';
  });
}

function sinceOf(input: AttentionInput): number {
  return input.lastLook ?? input.now - FIRST_RUN_WINDOW_MS;
}

export function buildAttention(input: AttentionInput): AttentionBrief {
  const { now, seen } = input;
  const sources = { ...input.sources, approvals: input.sources.approvals ?? OFF, asks: input.sources.asks ?? OFF };
  const since = sinceOf(input);
  const tasksOn = contributes(sources.tasks);
  // Proposals live on the task board, so tasks turned off hides them too.
  const proposalsOn = contributes(sources.proposals) && sources.tasks.state !== 'off';

  const sessionsByKey = new Map<string, Session>();
  for (const session of input.sessions) {
    const key = getSessionKey(session);
    if (key) sessionsByKey.set(key, session);
  }

  // Sessions linked to a running task fold into its running or gone-quiet card. A session
  // linked to any other run stays its own item, so its failure is not hidden.
  const linkedKeys = new Set<string>();
  if (tasksOn) {
    for (const task of input.tasks) {
      if (task.run?.status !== 'running' || CLOSED_TASK_STATUSES.has(task.status)) continue;
      // A failed session stays out so it still shows as a session failure: a live error, or a
      // listed run that ended failed while the task's snapshot still says running.
      for (const key of [task.run.sessionKey, task.run.childSessionKey]) {
        if (!key) continue;
        if (!isLinkedSessionFailed(key, sessionsByKey, input)) linkedKeys.add(key);
      }
    }
  }

  const items: AttentionItem[] = [
    ...(tasksOn ? taskItems(input, sessionsByKey) : []),
    ...(proposalsOn
      ? input.proposals
        .filter((p) => p.status === 'pending')
        .map((p) => proposalItem(p, input.tasks, sources.proposals))
      : []),
    ...(contributes(sources.crons) ? cronItems(input, since, now, sources.crons) : []),
    ...(contributes(sources.approvals) ? approvalItems(input.approvals ?? [], input, sources.approvals) : []),
    ...(contributes(sources.sessions) ? sessionItems(input, linkedKeys) : []),
    ...(contributes(sources.asks) ? input.asks ?? [] : []),
  ];

  const decide = [
    ...rankItems(items.filter((i) => i.kind === 'approval'), now),
    ...rankItems(items.filter((i) => i.section === 'decide' && i.kind !== 'approval'), now),
  ];
  const decideIds = new Set(decide.map((i) => `${i.source}:${i.sourceId}`));
  const blockedAll = rankItems(items.filter((i) => i.section === 'blocked'), now);
  const progress = rankItems(items.filter((i) => i.section === 'progress'), now);
  const finishedAll = items
    .filter((i) => i.section === 'finished' && !decideIds.has(`${i.source}:${i.sourceId}`))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));

  const allLive = sourcesAllLive(sources);

  const blocked = blockedAll.filter((i) => !wasSeen(i, seen));

  return {
    decide,
    blocked,
    progress,
    finished: finishedAll.filter((i) => !wasSeen(i, seen)),
    seen: {
      blocked: blockedAll.filter((i) => wasSeen(i, seen)),
      finished: finishedAll.filter((i) => wasSeen(i, seen)),
    },
    sources,
    since,
    allClear: allLive && decide.length === 0 && blocked.length === 0 && progress.length === 0,
  };
}
