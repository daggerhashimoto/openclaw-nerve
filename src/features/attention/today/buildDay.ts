/**
 * The Today digest's normalizer: tasks, crons, their runs and sessions turned into the chats of
 * the day and what got done. Pure: the day is the viewer's local day around `input.now`, and
 * every time comes from the input.
 *
 * Whose turn a chat is and what is failing are not decided here: they come from the board
 * (buildBoard), the derivation Now reads too, so the two tabs never disagree.
 *
 * Chats today holds every session active today, subagents nested under their parent, ordered by
 * turn: failing, then waiting on the operator, then working, then by recency, where a family
 * takes its most urgent member's place. Runs under a chat that finished fine fold into one quiet
 * line under it (`finished`). Nothing in Chats is repeated in Done.
 *
 * - failing: the board's failing lane, newest first, each with the item Now's actions run on and,
 *   for a cron, what its runs say today;
 * - done: tasks that reached done today, each with the pull requests it merged today, and crons
 *   that failed today but no longer fail ("failed 09:00, recovered 12:03"), strictly newest first;
 * - cronsOk: cron receipts, folded into one quiet line with a row per job.
 */

import type { KanbanTask, TaskActor, TaskFeedback } from '@/features/kanban/types';
import type { CronRunEntry } from '@/features/workspace/cronReceipts';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { goodCheckSince, isFailedCronStatus, isOkCronStatus } from '@/features/workspace/cronStatus';
import { cronTitle } from '@/features/workspace/cronTitle';
import {
  getSessionAgentId,
  inferParentSessionKey,
  isCronRunSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import { isSessionLive, lastRunEnd } from '@/lib/paneState';
import { getSessionKey, type GranularAgentState, type Session } from '@/types';
import { formatClock } from '../briefCopy';
import { channelOf, sessionDisplayName } from '../sessionNames';
import type { AttentionItem, SourceStatus } from '../types';
import type { ThreadSummary } from '../useAttentionSummaries';
import type { ChatState } from '../buildBoard';

export { channelOf };

const MODEL_RUN_RE = /:explicit:model-run-/;
const PR_LINK_RE = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const PR_REF_RE = /(?:^|[^\w&/])#(\d{1,6})\b/g;
const MERGED_RE = /\bmerged\b/i;
/** Phrases that introduce a referenced/contextual PR or issue rather than the PR this task merged. */
const CONTEXT_REF_RE = /\b(?:after|before|since|from|per|see|refs?|related\s+to|follow[- ]?up\s+(?:to|from|of)|stacked\s+on|based\s+on|rebased\s+(?:on|onto|over|after)|depends?\s+on|blocked\s+by|supersedes?|replaces?|instead\s+of|closes?|fixes?|resolves?|addresses?)\s+(?:(?:PR|pull(?:\s+request)?)\s+)?$/i;

export type DaySource = 'tasks' | 'crons' | 'cronRuns' | 'sessions';
export type DayKind = 'task' | 'cron' | 'session';

export type { CronRunEntry } from '@/features/workspace/cronReceipts';

export interface ReceiptCounts {
  okRuns: number;
  failedRuns: number;
  skippedRuns: number;
  unknownRuns: number;
  manualRuns: number;
}

/** Where a Nudge or Ask on a row goes, with a line of context for the agent. */
export interface ReplyTarget {
  sessionKey: string;
  /** The row's own session has ended; this asks its parent about it. */
  ask: boolean;
  context?: string;
}

export interface MergedPr {
  number: number;
  href?: string;
  at: number;
}

/** What a cron row knows about its job today. */
export interface CronDay extends ReceiptCounts {
  job: CronJob;
  /** The board lists the job as failing ({@link cronLatestState}). */
  failing: boolean;
  /** Not paused. A one-time job goes off by itself, so it is not paused either. */
  enabled: boolean;
  /** Today's failed runs, oldest first. */
  failedAt: number[];
  /** The first good run after today's last failure, when the job is no longer failing. */
  recoveredAt?: number;
  /** A check of its trigger that went well after the last failure, when no run has since. */
  checkedAt?: number;
  /** Whether the source could guarantee coverage of the window. */
  partial: boolean;
  /** The newest relevant receipt: the last failure on a failure row, otherwise the last record. */
  latest?: CronRunEntry;
  nextRun?: number;
  /** The error belonging to this receipt, or board fallback when no history exists. */
  error?: string;
}

export interface DayRow {
  key: string;
  at: number;
  kind: DayKind;
  title: string;
  /** A task's result or newest note. */
  detail?: string;
  /** Pull requests a done task merged today. */
  prs?: MergedPr[];
  /** The session whose thread the row's "What happened" reads. */
  sessionKey?: string;
  agentId?: string;
  taskId?: string;
  cronId?: string;
  /** A failing cron: the pane is red. */
  failed: boolean;
  cron?: CronDay;
  /** The item Now's actions run on (Run now, Pause), for failing crons. */
  item?: AttentionItem;
  target?: ReplyTarget;
}

export interface ChatRow {
  key: string;
  title: string;
  agentId?: string;
  channel?: string;
  lastActivity: number;
  topLevel: boolean;
  /** Started by another session (a subagent): its "user" is the parent agent, not the operator. */
  spawned: boolean;
  running: boolean;
  /** Failing now, as the board counts it. */
  failing: boolean;
  /**
   * The pane is red: failing now, as the board judges it (marked seen or not), so the pane and
   * the counts never disagree. A failed run parked with Later, or one a newer run of its task
   * replaced, is not red; its end still says how it ended.
   */
  failed: boolean;
  /** A failure parked with Later: the desktop lists it only in the Later group. */
  parked?: boolean;
  /** A spawned session whose run ended: replies go to its parent. */
  ended: boolean;
  /** How and when an ended run ended; `failed` when that end was a failure. */
  end?: { at: number; status: string; failed: boolean; error?: string };
  /** Whose turn it is, from the board: failing, waiting on the operator, working, or none. */
  turn: TurnMarker;
  /** The question its agent put to the operator, when that is why it waits. */
  ask?: string;
  /** The decision on Now that holds it (Review, Approval). */
  needs?: string;
  target: ReplyTarget;
  /** Chats and runs under it that still matter: working, waiting, failed or idle. */
  children: ChatRow[];
  /** Runs under it that finished fine, newest first; shown folded into one line. */
  finished: ChatRow[];
}

export interface DayStats {
  /** Chats active today, subagents included. */
  sessions: number;
  /** Of those, the chats the operator talks in (not started by another session). */
  chats: number;
  /** Of those, the runs other sessions started (subagents, task runs). */
  runs: number;
  /** Tasks that reached done today. */
  done: number;
  merged: number;
  cronOk: number;
  receipts: ReceiptCounts;
  /** Cron jobs failing now. A failure a later run recovered is not counted. */
  cronFailed: number;
  /** Everything failing now, as the board counts it. */
  failing: number;
  /** One or more visible jobs have incomplete coverage. */
  cronPartial: boolean;
}

export interface DayInput {
  now: number;
  tasks: KanbanTask[];
  crons: CronJob[];
  /** Runs per job id, for the jobs that ran today. */
  cronRuns: Record<string, CronRunEntry[]>;
  partialJobs?: ReadonlySet<string>;
  missingJobs?: boolean;
  sessions: Session[];
  agentStatus: Record<string, GranularAgentState>;
  busyState: Record<string, boolean>;
  /** Each session's turn, from the board. */
  chatStates: ReadonlyMap<string, ChatState>;
  /** Everything the board holds failing, marked seen or not. */
  failingItems: readonly AttentionItem[];
  /** Thread summaries, for naming a run that has no task or label. */
  summaries?: Record<string, ThreadSummary>;
  /** Agent ids to display names. */
  agentNames: ReadonlyMap<string, string>;
  sources: Record<DaySource, SourceStatus>;
}

export interface Day {
  /** When the working day started (04:00 local; see {@link startOfWorkingDay}). */
  dayStart: number;
  /** `YYYY-MM-DD` of the working day's start, the day paragraph's cache key. */
  dayKey: string;
  stats: DayStats;
  /** The board's failing lane, newest failure first; crons carry what today's runs say. */
  failing: DayRow[];
  /** Tasks newest first, then recovered and paused cron failures newest first. */
  done: DayRow[];
  /** Successful cron runs, a row per job, newest first. */
  cronsOk: DayRow[];
  chats: ChatRow[];
}

export function startOfLocalDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** The operator's working day starts at 04:00 local, so working past midnight keeps the day. */
export const WORKING_DAY_HOUR = 4;

/** When the working day holding `now` started: 04:00 today, or 04:00 yesterday before that. */
export function startOfWorkingDay(now: number): number {
  const date = new Date(now);
  if (date.getHours() < WORKING_DAY_HOUR) date.setDate(date.getDate() - 1);
  date.setHours(WORKING_DAY_HOUR, 0, 0, 0);
  return date.getTime();
}

/** The working day is still yesterday's (before 04:00): the board names it by its weekday. */
export function isLateNight(now: number): boolean {
  return new Date(now).getHours() < WORKING_DAY_HOUR;
}

export function localDayKey(now: number): string {
  const date = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The working day's key: the date its 04:00 start fell on. */
export function workingDayKey(now: number): string {
  return localDayKey(startOfWorkingDay(now));
}

function agentIdOf(actor?: TaskActor | string): string | undefined {
  return actor?.startsWith('agent:') ? actor.slice('agent:'.length) : undefined;
}

function isoToMs(value?: string | number): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// ── Pull requests ────────────────────────────────────────────────────

export interface PrMention {
  number: number;
  /** `owner/repo`, when a full link named it. */
  repo?: string;
  href?: string;
}

/** Every pull request a text names: full GitHub pull links, and `#123` references. */
export function prMentions(text: string): PrMention[] {
  const found = new Map<number, PrMention>();
  for (const match of text.matchAll(PR_LINK_RE)) {
    const number = Number(match[2]);
    found.set(number, { number, repo: match[1], href: `https://github.com/${match[1]}/pull/${number}` });
  }
  const withoutLinks = text.replace(PR_LINK_RE, ' ');
  for (const match of withoutLinks.matchAll(PR_REF_RE)) {
    const number = Number(match[1]);
    if (!found.has(number)) found.set(number, { number });
  }
  return [...found.values()];
}

/**
 * When a done task was finished. `updatedAt` is not used: reordering a column re-stamps every
 * card in it, so an old card would look finished today. Cards from before `completedAt` existed
 * fall back to their result time, then their newest note.
 */
export function doneTimeOf(task: KanbanTask): number | undefined {
  if (task.completedAt !== undefined) return task.completedAt;
  if (task.resultAt !== undefined) return task.resultAt;
  const notes = (task.feedback ?? []).map((note) => note?.at).filter((at): at is number => typeof at === 'number');
  return notes.length ? Math.max(...notes) : undefined;
}

/**
 * The pull requests a done task says were merged, each at the time of the text that says so.
 * A note counts when it says "merged" and names the PR (`Merged #456 as 8a0b787`,
 * `Merge watch: #458 merged as ...`); a full pull link in the task's own result counts too,
 * since the task was closed on it. Mentions without the word ("PR #456 awaiting approval") do not.
 */
/**
 * Pull requests merged by `text`, evaluated per clause so contextual references like
 * `"after #550"`, `"rebased on #550"`, or `"closes #120"` do not get attributed as merged PRs.
 */
function mergedPrMentions(text: string, allowFullLinksWithoutMerged: boolean): PrMention[] {
  const found = new Map<number, PrMention>();
  // Normalize single wrapped line breaks into spaces so wrapped prose ("PR #553\nmerged cleanly.")
  // stays intact while preserving sentence, semicolon, bullet-list, and paragraph boundaries.
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]*\n[ \t]*\n[ \t\n]*/g, '\n\n')
    .replace(/(?<!\n)\n(?!\n|[\t ]*[-*•]\s)/g, ' ');
  const clauses = normalized.split(/(?<=[.!?])\s+|\s*;\s*|\n{2,}|\n(?=[\t ]*[-*•]\s)/);
  for (const clause of clauses) {
    if (!clause.trim()) continue;
    const hasMerged = MERGED_RE.test(clause);
    if (!hasMerged && !allowFullLinksWithoutMerged) continue;

    for (const match of clause.matchAll(PR_LINK_RE)) {
      const idx = match.index ?? 0;
      if (CONTEXT_REF_RE.test(clause.slice(0, idx))) continue;
      const number = Number(match[2]);
      found.set(number, { number, repo: match[1], href: `https://github.com/${match[1]}/pull/${number}` });
    }

    if (!hasMerged) continue;
    // Preserve character offsets when masking full URLs so contextual-prefix checks stay exact.
    const withoutLinks = clause.replace(PR_LINK_RE, (full) => ' '.repeat(full.length));
    for (const match of withoutLinks.matchAll(PR_REF_RE)) {
      const idx = (match.index ?? 0) + match[0].indexOf('#');
      if (CONTEXT_REF_RE.test(withoutLinks.slice(0, idx))) continue;
      const number = Number(match[1]);
      if (!found.has(number)) found.set(number, { number });
    }
  }
  return [...found.values()];
}

export function mergedPrs(task: KanbanTask, doneAt: number): Array<PrMention & { at: number }> {
  const out = new Map<number, PrMention & { at: number }>();
  const add = (mention: PrMention, at: number) => {
    const existing = out.get(mention.number);
    if (!existing) out.set(mention.number, { ...mention, at });
    else if (!existing.href && mention.href) out.set(mention.number, { ...existing, repo: mention.repo, href: mention.href });
  };
  const result = task.result ?? '';
  const resultAt = task.resultAt ?? doneAt;
  for (const mention of mergedPrMentions(result, true)) {
    add(mention, resultAt);
  }
  for (const note of task.feedback ?? []) {
    if (!note?.note) continue;
    for (const mention of mergedPrMentions(note.note, false)) add(mention, note.at);
  }
  // A bare #123 takes its link from any full link to the same number elsewhere on the task.
  const texts = [result, ...(task.feedback ?? []).map((note) => note?.note ?? '')].join('\n');
  for (const mention of prMentions(texts)) {
    const known = out.get(mention.number);
    if (known && !known.href && mention.href) out.set(mention.number, { ...known, repo: mention.repo, href: mention.href });
  }
  return [...out.values()];
}

// ── Crons ────────────────────────────────────────────────────────────

export interface CronLatest {
  /** The latest run failed, and nothing since says the job is well. */
  failed: boolean;
  /** The job is failing now: that failure is the operator's to look at. */
  failing: boolean;
  /** The latest run went well. */
  ok: boolean;
  /** When that latest run ran. */
  at?: number;
  /** A check of its trigger that went well after the latest run failed. */
  checkedAt?: number;
  /** The scheduled runs read for it, newest first. */
  runs: CronRunEntry[];
  /** The run history's newest run is newer than the job's own last run. */
  fromHistory: boolean;
  newest?: CronRunEntry;
  error?: string;
}

/** Schedules that run once. The gateway switches such a job off after its run, however it went. */
const ONE_TIME_SCHEDULES = new Set<string>(['at', 'on-exit']);
/** How long a failed one-time job is listed: no later run can clear it. A failed task stays as long. */
const ONE_TIME_FAILURE_MS = 7 * 86_400_000;

/**
 * A job's latest state, the one rule for Now's Failing and Today: skipped runs do not count, and
 * the run history overrides the job's own last status only when its newest run is later. A failure
 * followed by a good run is not failing.
 *
 * Nor is one followed by a good check. A job with a trigger looks every few minutes and seldom
 * runs. A check that times out is recorded as a failed run, and the good checks after it are no
 * runs: they leave the last status and only set the gateway's count of failures in a row to zero.
 *
 * A job that is off is not failing, except a one-time job, which the gateway itself switched off.
 */
export function cronLatestState(job: CronJob, runs: CronRunEntry[] | undefined, now: number): CronLatest {
  const lastRun = isoToMs(job.lastRun);
  const sorted = [...(runs ?? [])]
    .filter((entry) => !entry.manual && entry.status.toLowerCase() !== 'skipped')
    .sort((a, b) => b.at - a.at);
  const newest = sorted[0];
  const fromHistory = newest !== undefined && (lastRun === undefined || newest.at > lastRun);
  const status = fromHistory ? newest.status : job.lastStatus;
  const at = fromHistory ? newest.at : lastRun;
  const checkedAt = isFailedCronStatus(status) ? goodCheckSince(job, at) : undefined;
  const failed = isFailedCronStatus(status) && checkedAt === undefined;
  return {
    failed,
    failing: failed && (job.enabled || (ONE_TIME_SCHEDULES.has(job.scheduleKind) && now - (at ?? now) <= ONE_TIME_FAILURE_MS)),
    ok: isOkCronStatus(status),
    at,
    checkedAt,
    runs: sorted,
    fromHistory,
    newest,
    error: (fromHistory ? newest.error : undefined) ?? job.lastError,
  };
}

// ── Sessions ─────────────────────────────────────────────────────────

export function sessionActivity(session: Session): number | undefined {
  const times = [session.updatedAt, session.lastActivityAt, isoToMs(session.lastActivity), session.endedAt]
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The session that spawned this one: spawnedBy, the explicit parent, or the parent its key implies. */
export function parentKeyOf(session: Session): string | undefined {
  const key = getSessionKey(session);
  for (const candidate of [session.spawnedBy, session.parentSessionKey, session.parentId]) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed && trimmed !== key) return trimmed;
  }
  return inferParentSessionKey(key) ?? undefined;
}

/** A session some other session started: subagent keys, or rows that name who spawned them. */
export function isSpawnedSession(session: Session): boolean {
  const key = getSessionKey(session);
  if (!key || isTopLevelAgentSessionKey(key) || isCronSessionKey(key) || isCronRunSessionKey(key)) return false;
  return isSubagentSessionKey(key)
    || Boolean(session.spawnedBy?.trim())
    || Boolean(session.parentSessionKey?.trim())
    || session.createdVia === 'spawn';
}

function isRunning(session: Session, input: Pick<DayInput, 'busyState' | 'agentStatus'>): boolean {
  return isSessionLive(session, input.busyState, input.agentStatus);
}

/**
 * When a spawned session's run ended, and how ({@link lastRunEnd}). Null for a chat, which goes on
 * after every turn, while the run goes on, and when nothing says it ended.
 */
export function sessionEnd(
  session: Session,
  input: Pick<DayInput, 'busyState' | 'agentStatus'>,
): { at: number; status: string; failed: boolean } | null {
  const end = isSpawnedSession(session) ? lastRunEnd(session, input.busyState, input.agentStatus) : null;
  const at = end ? end.at ?? sessionActivity(session) : undefined;
  return end && at !== undefined ? { at, status: end.status, failed: end.failed } : null;
}

function agentName(agentId: string | undefined, input: DayInput): string | undefined {
  return agentId ? input.agentNames.get(agentId) ?? agentId : undefined;
}

/** The first words of a summary, for naming a run: its first sentence, or its first eight words. */
function firstWords(text: string): string {
  const sentence = firstSentence(text).replace(/[.!?]+$/, '');
  const words = sentence.split(' ');
  return words.length <= 10 ? sentence : words.slice(0, 8).join(' ').replace(/[,;:]+$/, '');
}

/**
 * A chat in words. A run is never named by its parent agent's bare name: it takes its task's
 * title, else its own label, else the first words of its summary, else when it started.
 */
function sessionTitle(session: Session, input: DayInput): string {
  const key = getSessionKey(session);
  const agentId = getSessionAgentId(key) ?? undefined;
  if (isTopLevelAgentSessionKey(key)) return agentName(agentId, input) ?? session.label ?? 'Agent';
  const name = sessionDisplayName(key, input);
  const parent = agentName(agentId, input);
  // The agent's bare name, or its "Kim on telegram" fallback, never names a run.
  const generic = name === parent || name === 'Session' || (parent !== undefined && name.startsWith(`${parent} on `));
  if (!isSpawnedSession(session) || !generic) return name;
  const summary = input.summaries?.[key]?.text;
  if (summary) return firstWords(summary);
  const started = session.startedAt ?? sessionActivity(session);
  return started !== undefined ? `Run at ${formatClock(started)}` : 'Run';
}

/** Counted as a chat: anything people or agents talk in. Crons and summary runs are not. */
export function isChatSession(key: string): boolean {
  return Boolean(key) && !isCronSessionKey(key) && !isCronRunSessionKey(key) && !MODEL_RUN_RE.test(key);
}

// ── Builder ──────────────────────────────────────────────────────────

/**
 * The agent a done task belongs to: its assignee, the agent of its run or source session, the
 * agent who wrote its newest note, or the agent that created it. Cards an agent works through
 * notes alone (no assignee, no run) still get an owner to nudge.
 */
export function taskAgent(task: KanbanTask, runKey?: string): string | undefined {
  const fromKey = (key?: string) => (key ? getSessionAgentId(key) ?? undefined : undefined);
  const noteAuthor = [...(task.feedback ?? [])]
    .filter((note) => note?.by?.startsWith('agent:'))
    .sort((a, b) => b.at - a.at)[0]?.by;
  return agentIdOf(task.assignee)
    ?? fromKey(runKey)
    ?? fromKey(task.sourceSessionKey)
    ?? agentIdOf(noteAuthor)
    ?? agentIdOf(task.createdBy);
}

/** A task's newest note with words in it: anyone's, or with `fromAgents` the newest that is not the operator's. */
export function newestNote(task: KanbanTask, fromAgents = false): TaskFeedback | undefined {
  const notes = (task.feedback ?? []).filter((note) => note?.note?.trim() && !(fromAgents && note.by === 'operator'));
  return notes.length > 0 ? notes.reduce((a, b) => (b.at >= a.at ? b : a)) : undefined;
}

export function buildDay(input: DayInput): Day {
  const { now } = input;
  const dayStart = startOfWorkingDay(now);
  const today = (at: number | undefined): at is number => typeof at === 'number' && at >= dayStart && at <= now + 60_000;
  const sourceOn = (source: DaySource) => input.sources[source].state !== 'off';

  const sessionsByKey = new Map<string, Session>();
  for (const session of input.sessions) {
    const key = getSessionKey(session);
    if (key) sessionsByKey.set(key, session);
  }
  const ends = new Map<string, { at: number; status: string; failed: boolean }>();
  for (const [key, session] of sessionsByKey) {
    const end = sessionEnd(session, input);
    if (end) ends.set(key, end);
  }

  /** A reply to a session; one that has ended goes to its parent with a line about it. */
  const targetFor = (key: string, context: string | undefined): ReplyTarget => {
    const session = sessionsByKey.get(key);
    const end = ends.get(key);
    const parent = session ? parentKeyOf(session) : undefined;
    if (end && parent) {
      const title = session ? sessionTitle(session, input) : key;
      const ended = `the subagent "${title}" (${key}), which ${end.failed ? `ended ${end.status}` : 'finished'} at ${formatClock(end.at)}`;
      return { sessionKey: parent, ask: true, context: context ? `${context} It ran in ${ended}.` : `About ${ended}.` };
    }
    return { sessionKey: key, ask: false, context };
  };

  // Tasks, each with the pull requests it merged today. A PR several cards mention goes to the
  // card whose note merged it last.
  const tasks: DayRow[] = [];
  let merged = 0;
  if (sourceOn('tasks')) {
    const prOwner = new Map<number, { taskId: string; titleMatch: boolean; pr: MergedPr }>();
    const doneTasks: Array<{ task: KanbanTask; at: number }> = [];
    for (const task of input.tasks) {
      if (task.status !== 'done') continue;
      const at = doneTimeOf(task);
      if (at === undefined || !today(at)) continue;
      doneTasks.push({ task, at });
      const titlePrs = new Set(prMentions(task.title).map((mention) => mention.number));
      for (const pr of mergedPrs(task, at)) {
        if (!today(pr.at)) continue;
        const titleMatch = titlePrs.has(pr.number);
        const existing = prOwner.get(pr.number);
        if (existing) {
          const keepExisting =
            (existing.titleMatch && !titleMatch)
            || (existing.titleMatch === titleMatch && (existing.pr.at >= pr.at || (existing.pr.href && !pr.href)));
          if (keepExisting) {
            if (!existing.pr.href && pr.href) existing.pr = { ...existing.pr, href: pr.href };
            continue;
          }
        }
        prOwner.set(pr.number, { taskId: task.id, titleMatch, pr: { number: pr.number, href: pr.href ?? existing?.pr.href, at: pr.at } });
      }
    }
    merged = prOwner.size;
    for (const { task, at } of doneTasks) {
      const run = task.run;
      const runKey = run ? run.childSessionKey ?? run.sessionKey : undefined;
      const agentId = taskAgent(task, runKey);
      const replyKey = run?.sessionKey ?? task.sourceSessionKey ?? (agentId ? `agent:${agentId}:main` : undefined);
      const prs = [...prOwner.values()].filter((entry) => entry.taskId === task.id).map((entry) => entry.pr).sort((a, b) => a.number - b.number);
      tasks.push({
        key: `task:${task.id}`,
        at,
        kind: 'task',
        title: task.title,
        detail: task.result?.trim() || newestNote(task)?.note.trim(),
        ...(prs.length > 0 ? { prs } : {}),
        sessionKey: runKey,
        agentId,
        taskId: task.id,
        failed: false,
        target: replyKey ? targetFor(replyKey, `About the task "${task.title}", done at ${formatClock(at)}.`) : undefined,
      });
    }
  }
  tasks.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));

  // Crons: failing ones pinned, today's other failures as one line per job, good runs folded.
  const failing: DayRow[] = [];
  const cronLines: DayRow[] = [];
  const cronsOk: DayRow[] = [];
  const midnight = startOfLocalDay(now);
  const receipts: ReceiptCounts = { okRuns: 0, failedRuns: 0, skippedRuns: 0, unknownRuns: 0, manualRuns: 0 };
  const cronPartial = Boolean(
    input.missingJobs || input.partialJobs?.size || input.crons.some(job => job.listPartial) ||
    input.sources.cronRuns.state !== 'live' || input.sources.crons.state !== 'live',
  );
  // The board decides what is failing; a cron there carries what today's runs say about it.
  const failingCrons = new Map<string, AttentionItem>();
  for (const item of input.failingItems) if (item.kind === 'cron-failed') failingCrons.set(item.sourceId, item);
  if (sourceOn('crons')) {
    const cronSessionOf = (jobId: string) => {
      for (const key of sessionsByKey.keys()) {
        if (isCronSessionKey(key) && key.endsWith(`:cron:${jobId}`)) return key;
      }
      return undefined;
    };
    for (const job of input.crons) {
      const entries = input.cronRuns[job.id] ?? [];
      const latest = cronLatestState(job, entries, now);
      const todays = entries.filter(entry => entry.at >= midnight && entry.at <= now + 60_000).sort((a, b) => a.at - b.at);
      const partial = input.partialJobs?.has(job.id) ?? false;
      const scheduled = todays.filter(entry => !entry.manual);
      const ok = scheduled.filter(entry => isOkCronStatus(entry.status));
      const failures = scheduled.filter(entry => isFailedCronStatus(entry.status));
      const skipped = scheduled.filter(entry => entry.status.toLowerCase() === 'skipped');
      const isFailing = failingCrons.has(job.id);
      if (!isFailing && !todays.length) continue;

      const sessionKey = cronSessionOf(job.id);
      const lastFailure = failures.at(-1);
      // A job failing since before midnight keeps the receipt of that failure. Today's counts do not.
      const { newest: lastRead } = latest;
      const receipt = lastFailure ?? (
        isFailing && latest.failed && lastRead && isFailedCronStatus(lastRead.status) && lastRead.at >= (latest.at ?? 0)
          ? lastRead : undefined
      );
      const recoveredAt = !latest.failed && lastFailure
        ? ok.find((entry) => entry.at > lastFailure.at)?.at
        : undefined;
      const cron: CronDay = {
        job,
        failing: isFailing,
        enabled: job.enabled || ONE_TIME_SCHEDULES.has(job.scheduleKind),
        failedAt: failures.map((entry) => entry.at),
        ...(recoveredAt !== undefined ? { recoveredAt } : {}),
        ...(latest.checkedAt !== undefined ? { checkedAt: latest.checkedAt } : {}),
        okRuns: ok.length,
        failedRuns: failures.length,
        skippedRuns: skipped.length,
        unknownRuns: scheduled.length - ok.length - failures.length - skipped.length,
        manualRuns: todays.length - scheduled.length,
        partial,
        latest: receipt,
        nextRun: isoToMs(job.nextRun),
        error: lastFailure?.error ?? (isFailing ? latest.error : undefined),
      };
      const title = cronTitle(job);
      const base = {
        kind: 'cron' as const,
        title,
        cronId: job.id,
        agentId: sessionKey ? getSessionAgentId(sessionKey) ?? undefined : undefined,
        sessionKey: receipt?.sessionKey ?? sessionKey,
        cron,
      };

      if (isFailing) {
        const item = failingCrons.get(job.id)!;
        failing.push({ ...base, key: `cron:${job.id}:failing`, at: item.updatedAt, failed: true, item });
      } else if (lastFailure) {
        cronLines.push({ ...base, key: `cron:${job.id}:failed`, at: recoveredAt ?? lastFailure.at, failed: false });
      }

      const newest = todays.at(-1);
      if (newest) {
        receipts.okRuns += cron.okRuns;
        receipts.failedRuns += cron.failedRuns;
        receipts.skippedRuns += cron.skippedRuns;
        receipts.unknownRuns += cron.unknownRuns;
        receipts.manualRuns += cron.manualRuns;
        cronsOk.push({
          ...base, key: `cron:${job.id}:ok`, at: newest.at, failed: false,
          sessionKey: newest.sessionKey ?? sessionKey,
          cron: { ...cron, latest: newest, error: newest.error },
        });
      }
    }
  }
  // Failures the board holds that are not crons: a task run, a session.
  for (const item of input.failingItems) {
    if (item.kind === 'cron-failed') continue;
    failing.push({
      key: `item:${item.key}`,
      at: item.updatedAt,
      kind: item.source === 'tasks' ? 'task' : 'session',
      title: item.title,
      sessionKey: item.detail.sessionKey,
      agentId: item.ownerId,
      ...(item.source === 'tasks' ? { taskId: item.sourceId } : {}),
      failed: true,
      item,
    });
  }
  // A cron the board holds whose job the day did not read (its runs are older than today).
  for (const [jobId, item] of failingCrons) {
    if (failing.some((row) => row.cronId === jobId)) continue;
    failing.push({ key: `cron:${jobId}:failing`, at: item.updatedAt, kind: 'cron', title: item.title, cronId: jobId, failed: true, item });
  }
  failing.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  cronLines.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  cronsOk.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));

  // Chats active today, subagents under their parent.
  const chatRows = new Map<string, ChatRow>();
  const parents = new Map<string, string | undefined>();
  if (sourceOn('sessions')) {
    for (const [key, session] of sessionsByKey) {
      if (!isChatSession(key)) continue;
      const activity = sessionActivity(session);
      if (!today(activity)) continue;
      const end = ends.get(key);
      const running = isRunning(session, input);
      const state = input.chatStates.get(key);
      // A chat with no messages has nothing to say: it is not listed or counted unless it is lit.
      if (input.summaries?.[key]?.status === 'empty' && !running && !state?.lane) continue;
      const failingNow = state?.lane === 'failing';
      chatRows.set(key, {
        key,
        title: sessionTitle(session, input),
        agentId: getSessionAgentId(key) ?? undefined,
        channel: channelOf(session),
        lastActivity: activity,
        topLevel: isTopLevelAgentSessionKey(key),
        spawned: isSpawnedSession(session),
        running,
        failing: failingNow,
        // The board judges a failed run (see buildAttention's session items), so the pane says
        // what the counts say.
        failed: failingNow,
        ...(state?.parked ? { parked: true } : {}),
        ended: Boolean(end),
        ...(end ? { end: { at: end.at, status: end.status, failed: end.failed, ...(end.failed && session.lastRunError?.trim() ? { error: session.lastRunError.trim() } : {}) } } : {}),
        turn: state?.lane ?? null,
        ...(state?.ask ? { ask: state.ask } : {}),
        ...(state?.why ? { needs: state.why } : {}),
        target: targetFor(key, undefined),
        children: [],
        finished: [],
      });
      parents.set(key, isTopLevelAgentSessionKey(key) ? undefined : parentKeyOf(session));
    }
  }
  const roots: ChatRow[] = [];
  const attachedParent = new Map<string, string>();
  const wouldCycle = (childKey: string, parentKey: string): boolean => {
    const seen = new Set<string>([childKey]);
    let cur: string | undefined = parentKey;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = attachedParent.get(cur);
    }
    return false;
  };
  for (const row of chatRows.values()) {
    const parent = parents.get(row.key);
    const parentRow = parent ? chatRows.get(parent) : undefined;
    if (parentRow && !wouldCycle(row.key, parentRow.key)) {
      parentRow.children.push(row);
      attachedParent.set(row.key, parentRow.key);
    } else {
      roots.push(row);
    }
  }
  // By turn: a family takes the place of its most urgent member, then the newest activity.
  const TURN_RANK: Record<Exclude<TurnMarker, null>, number> = { failing: 0, waiting: 1, working: 2 };
  const ranks = new Map<string, number>();
  const newests = new Map<string, number>();
  const byTurn = (a: ChatRow, b: ChatRow) =>
    (ranks.get(a.key) ?? 3) - (ranks.get(b.key) ?? 3)
    || (newests.get(b.key) ?? b.lastActivity) - (newests.get(a.key) ?? a.lastActivity)
    || a.key.localeCompare(b.key);
  const sortTree = (rows: ChatRow[]) => {
    for (const row of rows) {
      // Runs that finished fine fold into one line; the rest stay rows.
      const done = row.children.filter((child) => child.ended && !child.end?.failed && !child.failed && !child.turn && child.children.length === 0);
      row.finished = done.sort((a, b) => (b.end?.at ?? 0) - (a.end?.at ?? 0) || a.key.localeCompare(b.key));
      row.children = row.children.filter((child) => !done.includes(child));
      sortTree(row.children);
      let rank = row.turn ? TURN_RANK[row.turn] : 3;
      let newest = row.lastActivity;
      for (const child of row.children) {
        rank = Math.min(rank, ranks.get(child.key) ?? 3);
        newest = Math.max(newest, newests.get(child.key) ?? child.lastActivity);
      }
      ranks.set(row.key, rank);
      newests.set(row.key, newest);
    }
    rows.sort(byTurn);
  };
  sortTree(roots);

  return {
    dayStart,
    dayKey: workingDayKey(now),
    stats: {
      sessions: chatRows.size,
      chats: [...chatRows.values()].filter((row) => !row.spawned).length,
      runs: [...chatRows.values()].filter((row) => row.spawned).length,
      done: tasks.length,
      merged,
      cronOk: receipts.okRuns,
      receipts,
      cronFailed: failingCrons.size,
      failing: input.failingItems.length,
      cronPartial,
    },
    failing,
    // One timeline: tasks and recovered crons together, strictly newest first.
    done: [...tasks, ...cronLines].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
    cronsOk,
    chats: roots,
  };
}

export function flattenChats(rows: ChatRow[]): ChatRow[] {
  return rows.flatMap((row) => [row, ...flattenChats(row.children), ...row.finished]);
}

/**
 * Today's chats as the desktop board shows them, where Failing and Waiting on you already hold the
 * chats that fail or wait (each item appears once on the page). Those rows leave; their working
 * or quiet subagents move up into their place. What is left splits by turn: families with work
 * in them go to Working, the rest to Chats today, each in Today's order.
 */
export function splitDeskChats(chats: readonly ChatRow[]): { working: ChatRow[]; earlier: ChatRow[] } {
  const prune = (row: ChatRow): ChatRow[] => {
    const children = row.children.flatMap(prune);
    if (row.turn === 'waiting' || row.turn === 'failing' || row.parked) return children;
    return [{ ...row, children }];
  };
  const works = (row: ChatRow): boolean => row.turn === 'working' || row.children.some(works);
  const roots = chats.flatMap(prune);
  return { working: roots.filter(works), earlier: roots.filter((row) => !works(row)) };
}

/** Whose turn a chat is: failing, waiting on the operator, working, or nothing to say. */
export type TurnMarker = 'failing' | 'waiting' | 'working' | null;

/**
 * The first sentence of a summary, whole: it ends at `.`, `!` or `?` followed by a space and a
 * capital (or the end of the text), so "v1.6.0", "e.g. this" and "PR #460." do not cut it.
 */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const match = /^.+?[.!?]["')\]]*(?=\s+["'([]?[A-Z0-9]|$)/.exec(flat);
  return match ? match[0] : flat;
}

/** One waiting item for the paragraph, in words: who asks what, or which decision is open. */
function waitingLine(item: AttentionItem, agentNames: ReadonlyMap<string, string>): string {
  const who = item.ownerId ? agentNames.get(item.ownerId) ?? item.ownerId : undefined;
  switch (item.kind) {
    case 'ask':
      return `${item.title} asks: ${flatten(item.detail.ask ?? '')}`;
    case 'approval':
      return `${who ?? 'An agent'} waits for approval to run: ${flatten(item.title)}`;
    case 'review':
      return `Review: ${flatten(item.title)}${who ? ` (${who} says done)` : ''}`;
    case 'proposal':
      return `${who ?? 'An agent'} proposes: ${flatten(item.title)}`;
    default:
      return flatten(item.title);
  }
}

/** One failing item for the paragraph, with its error when it has one. */
function failingLine(row: DayRow): string {
  const error = row.item?.detail.error ?? row.cron?.error;
  const what = row.kind === 'cron' ? `Cron ${flatten(row.title)} is failing` : `${flatten(row.title)} failed`;
  return error ? `${what}: ${flatten(error)}` : what;
}

/**
 * The day's compact facts for the paragraph: what waits on the operator, what is failing, what
 * got done, a short line per chat, and the sources that were not read. The counts ride along for
 * the cache but the paragraph does not state them; the facts line on the page does. Successful
 * and recovered cron runs are left out. Lines carry no ages, so the facts only change when
 * something new happens.
 */
/** Viewer timezone identifier and UTC offset for Day Brief cache isolation across timezones. */
export function viewerTimeZone(at: number): string {
  const offsetMin = -new Date(at).getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone ? `${zone} (${offset})` : offset;
  } catch {
    return offset;
  }
}

export function dayFacts(day: Day, missing: string[], waiting: readonly AttentionItem[], agentNames: ReadonlyMap<string, string>): {
  day: string;
  tz: string;
  counts: { sessions: number; done: number; merged: number; cronFailed: number };
  waiting: string[];
  failing: string[];
  done: string[];
  chats: string[];
  missing: string[];
} {
  const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 197).trimEnd()}...` : text);
  const taskLines = day.done.filter((row) => row.kind === 'task').flatMap((row) => [
    clip(`${formatClock(row.at)} Task done: ${flatten(row.title)}`),
    ...(row.prs ?? []).map((pr) => clip(`${formatClock(pr.at)} PR #${pr.number} merged (${flatten(row.title)})`)),
  ]);
  const chatLines = flattenChats(day.chats).map((row) => clip([
    flatten(row.title),
    row.channel,
    row.turn === 'working' ? 'working' : undefined,
    row.turn === 'waiting' ? 'waiting on the operator' : undefined,
    row.failing ? 'failing' : row.ended ? (row.end?.failed ? `ended ${row.end.status}` : 'finished') : undefined,
  ].filter(Boolean).join(', ')));
  return {
    day: day.dayKey,
    tz: viewerTimeZone(day.dayStart),
    counts: {
      sessions: day.stats.sessions,
      done: day.stats.done,
      merged: day.stats.merged,
      cronFailed: day.stats.cronFailed,
    },
    waiting: waiting.map((item) => clip(waitingLine(item, agentNames))).slice(0, 20),
    failing: day.failing.map((row) => clip(failingLine(row))).slice(0, 20),
    done: taskLines.slice(0, 40),
    chats: chatLines.slice(0, 30),
    missing,
  };
}
