/**
 * Kanban API Routes
 *
 * GET    /api/kanban/tasks          — List tasks (with filters + pagination)
 * POST   /api/kanban/tasks          — Create a task
 * GET    /api/kanban/tasks/:id      — Get a task by id
 * PATCH  /api/kanban/tasks/:id      — Update a task (CAS versioned)
 * DELETE /api/kanban/tasks/:id      — Delete a task
 * POST   /api/kanban/tasks/:id/reorder — Reorder / move a task
 * GET    /api/kanban/config         — Get board config
 * PUT    /api/kanban/config         — Update board config
 * POST   /api/kanban/triage/sweep   — Plan (and optionally apply) auto-assign + dedupe
 * @module
 */

import { Hono, type Context } from 'hono';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
import {
  getKanbanStore,
  VersionConflictError,
  TaskNotFoundError,
  InvalidTaskStatusError,
  InvalidPrerequisiteError,
  InvalidBoardConfigError,
  InvalidTransitionError,
  ProposalNotFoundError,
  ProposalAlreadyResolvedError,
  matchesRunIdentifier,
} from '../lib/kanban-store.js';
import { InvalidKanbanAssigneeError, canonicalizeKanbanAssignee, kanbanRootAgentId, resolveKanbanAssigneeRootSessionKey } from '../lib/kanban-assignee.js';
import {
  MAX_LABELS,
  TRIAGE_ACTOR,
  TRIAGE_LABEL,
  createTriageOf,
  duplicateLabel,
  isAssignmentDismissed,
  isDuplicateDismissed,
  isEnded,
  isTriageable,
  isValidTriagePatterns,
  loadTriageRules,
  matchRule,
  normalizeTitle,
  planSweep,
  recordTriageLabels,
  staleDuplicateLabels,
  triageConfigOf,
} from '../lib/kanban-triage.js';
import { invokeGatewayTool } from '../lib/gateway-client.js';
import { gatewayRpcCall } from '../lib/gateway-rpc.js';
import { listPollSessions } from '../lib/list-poll-sessions.js';
import { pollDelayMs } from '../lib/gateway-poll.js';
import { gatewayLacks, gatewayUnsupportedAction } from '../lib/gateway-support.js';
import { withMutex } from '../lib/mutex.js';
import { config } from '../lib/config.js';
import { KanbanPreSendCreateError, LAUNCH_RETRY_ACTOR } from '../lib/kanban-launch-retry.js';
import { parseKanbanMarkers, stripKanbanMarkers } from '../lib/parseMarkers.js';
import {
  buildKanbanFallbackRunKey,
  launchKanbanFallbackSubagentViaRpc,
} from '../lib/kanban-subagent-fallback.js';
import type {
  CreateProposalInput,
  KanbanProposal,
  KanbanTask,
  TaskStatus,
  TaskPriority,
  TaskActor,
  ProposalStatus,
} from '../lib/kanban-store.js';

const app = new Hono();

const PARENT_ROOT_LOOKUP_ACTIVE_MINUTES = 7 * 24 * 60;
const PARENT_ROOT_LOOKUP_SESSIONS_LIMIT = 1000;
/**
 * The root an unassigned or operator task runs under: the main agent's own session. A task used to
 * run as a `sessions_spawn` child of Nerve's HTTP caller, which inherits the `/tools/invoke` deny
 * list (exec, shell, fs_write and more) and so could not run a shell.
 */
const DEFAULT_KANBAN_ROOT_SESSION_KEY = 'agent:main:main';

// ── Session completion poller ────────────────────────────────────────

/** Parse gateway tool response — unwraps content[0].text JSON wrapper if present. */
function parseGatewayResponse(result: unknown): Record<string, unknown> {
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    // Gateway wraps tool results in { content: [{ type: "text", text: "..." }] }
    const content = r.content as Array<Record<string, unknown>> | undefined;
    if (content?.[0]?.text && typeof content[0].text === 'string') {
      try { return JSON.parse(content[0].text); } catch {
        /* fall through */
      }
    }
    // Also check details (some tools put parsed data there)
    if (r.details && typeof r.details === 'object') return r.details as Record<string, unknown>;
    return r;
  }
  return {};
}

// ── Active poll timer tracking (for graceful shutdown) ───────────────

const activePollTimers = new Set<ReturnType<typeof setTimeout>>();
const activeBackgroundTasks = new Set<Promise<unknown>>();
let stopLaunchRetries: (() => void) | undefined;

function trackTimeout(fn: () => Promise<void>, ms: number): ReturnType<typeof setTimeout> {
  const id = setTimeout(() => {
    activePollTimers.delete(id);
    void trackBackgroundTask(fn()).catch(err => console.warn('[kanban] Poll failed', err));
  }, ms);
  activePollTimers.add(id);
  return id;
}

function trackBackgroundTask<T>(task: Promise<T>): Promise<T> {
  const tracked = task.finally(() => {
    activeBackgroundTasks.delete(tracked);
  });
  activeBackgroundTasks.add(tracked);
  return tracked as Promise<T>;
}

/** Cancel all active poll timers and await pending async launch bookkeeping (call on shutdown). */
export async function cleanupKanbanPollers(): Promise<void> {
  stopLaunchRetries?.();
  for (const t of activePollTimers) clearTimeout(t);
  activePollTimers.clear();
  while (activeBackgroundTasks.size) {
    await Promise.allSettled([...activeBackgroundTasks]);
    // A callback already running at shutdown may have scheduled another attempt.
    for (const t of activePollTimers) clearTimeout(t);
    activePollTimers.clear();
  }
  resumedRunKeys.clear();
}

interface GatewaySessionSummary {
  key?: string;
  sessionKey?: string;
  label?: string;
  status?: string;
  error?: string;
  agentState?: string;
  busy?: boolean;
  processing?: boolean;
  hasActiveRun?: boolean;
  endedAt?: number;
  runId?: string;
  currentRunId?: string;
  latestRunId?: string;
}

interface KanbanRunIdentity {
  correlationKey: string;
  childSessionKey?: string;
  runId?: string;
}

interface KanbanFallbackRunIdentity {
  correlationKey: string;
  parentSessionKey: string;
  childSessionKey?: string;
  expectedChildLabel: string;
  knownSessionKeysBefore: string[];
  runId?: string;
  launchUnconfirmed?: boolean;
}

interface PendingFallbackLaunch {
  sessionKey: string;
  parentSessionKey: string;
  label: string;
  prompt: string;
  model?: string;
  thinking?: string;
}

interface StartedTask {
  task: KanbanTask;
  fallbackLaunch: PendingFallbackLaunch;
}

class KanbanExecutionPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KanbanExecutionPreflightError';
  }
}

/** Prefer the named assignee. Only legacy gateways without a roster use the historical main root. */
async function launchRoot(assignee?: TaskActor): Promise<string> {
  const assigned = resolveKanbanAssigneeRootSessionKey(assignee);
  if (assigned) return assigned;
  if (await gatewayLacks('agents.list')) return DEFAULT_KANBAN_ROOT_SESSION_KEY;
  const select = 'Could not determine the default agent. Choose an assignee before running this task.';
  const roster = await gatewayRpcCall('agents.list', {}).catch((err: unknown) => {
    if (err instanceof Error && (/^unknown method:\s*agents\.list$/i.test(err.message)
      || ('gatewayUnsupported' in err && err.gatewayUnsupported === 'agents.list'))) return null;
    throw new KanbanExecutionPreflightError(select);
  }) as { defaultId?: unknown; mainKey?: unknown; agents?: Array<{ id?: unknown }> } | null;
  const id = roster?.defaultId;
  const root = roster?.mainKey === undefined ? 'main' : roster.mainKey;
  if (typeof id === 'string' && typeof root === 'string') {
    const key = `agent:${id}:${root}`;
    if (kanbanRootAgentId(key)) return key;
  }
  if (id !== undefined || roster?.mainKey !== undefined || Array.isArray(roster?.agents)) {
    throw new KanbanExecutionPreflightError(select);
  }
  return DEFAULT_KANBAN_ROOT_SESSION_KEY;
}

function storedRoot(task: KanbanTask): string | null {
  return task.run?.parentSessionKey ?? resolveKanbanAssigneeRootSessionKey(task.assignee)
    ?? (task.run?.sessionKey.startsWith('kanban-root:') ? DEFAULT_KANBAN_ROOT_SESSION_KEY : null);
}

function resolveKanbanLaunchOptions(options: {
  requestedModel?: string;
  taskModel?: string;
  defaultModel?: string;
  requestedThinking?: string;
  taskThinking?: string;
  defaultThinking?: string;
}): { model?: string; thinking: string } {
  const model = options.requestedModel ?? options.taskModel ?? options.defaultModel;
  const rawThinking = options.requestedThinking ?? options.taskThinking ?? options.defaultThinking;
  const trimmedThinking = typeof rawThinking === 'string' ? rawThinking.trim() : '';
  // Some models have no `off` level, and the gateway answers an unsupported one with an error text.
  const thinking = trimmedThinking !== '' && trimmedThinking.toLowerCase() !== 'off' ? trimmedThinking : 'low';

  return { model, thinking };
}

function findGatewayRunMatch(
  sessions: Array<Record<string, unknown>>,
  identity: KanbanRunIdentity,
): Record<string, unknown> | undefined {
  if (identity.childSessionKey) {
    const byChildSessionKey = sessions.find((session) => (
      String(session.childSessionKey ?? session.sessionKey ?? session.sessionId ?? '') === identity.childSessionKey
    ));
    if (byChildSessionKey) return byChildSessionKey;
  }

  if (identity.runId) {
    const byRunId = sessions.find((session) => String(session.runId ?? '') === identity.runId);
    if (byRunId) return byRunId;
  }

  return sessions.find((session) => String(session.label ?? '') === identity.correlationKey);
}

function getSessionKey(session: GatewaySessionSummary): string | null {
  if (typeof session.sessionKey === 'string' && session.sessionKey.trim()) return session.sessionKey;
  if (typeof session.key === 'string' && session.key.trim()) return session.key;
  return null;
}

function isFallbackChildSession(sessionKey: string, parentSessionKey: string): boolean {
  const agentId = kanbanRootAgentId(parentSessionKey);
  return !!agentId && sessionKey.startsWith(`agent:${agentId}:subagent:`);
}

function pickSpawnedChildSession(
  sessions: GatewaySessionSummary[],
  identity: KanbanFallbackRunIdentity,
  /**
   * A run picked up at start-up has no launch to compare the sessions with: every child under the root
   * looks new. It takes a child only when the child carries the label this run was launched with.
   */
  requireOwnLabel = false,
): GatewaySessionSummary | null {
  const unseenChildren = sessions.filter((session) => {
    const sessionKey = getSessionKey(session);
    if (!sessionKey) return false;
    if (!isFallbackChildSession(sessionKey, identity.parentSessionKey)) return false;
    return !identity.knownSessionKeysBefore.includes(sessionKey);
  });

  if (unseenChildren.length === 0) return null;

  if (requireOwnLabel) {
    // The run key is built from the label the child was created with, so the child's label gives the key back
    return unseenChildren.find(
      (session) => buildKanbanFallbackRunKey(String(session.label ?? '')) === identity.correlationKey,
    ) ?? null;
  }

  const exactLabelMatch = unseenChildren.find((session) => session.label === identity.expectedChildLabel);
  if (exactLabelMatch) return exactLabelMatch;

  return unseenChildren.length === 1 ? unseenChildren[0] : null;
}

function getLastAssistantText(
  messages: Array<Record<string, unknown>>,
  fallback = 'Completed (no result text)',
): string {
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  if (!lastAssistant) return fallback;

  const content = lastAssistant.content;
  if (typeof content === 'string' && content.trim()) return content;
  if (Array.isArray(content)) {
    const joined = (content as Array<Record<string, unknown>>)
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('');
    if (joined.trim()) return joined;
  }
  return fallback;
}

/** The notes from earlier rounds a run's instructions and its report carry, the newest ones. */
const KANBAN_PROMPT_MAX_NOTES = 5;

/**
 * The feedback notes a task had at `before`, or all of them when no time is given (a launch builds
 * the instructions from the task as it stands). A note written after a run started — a client can
 * PATCH feedback while the child runs — was in no prompt, so a report of that run must not name it.
 * Triage writes its own notes into the feedback; they are for the operator, not from them.
 */
function operatorNotesFor(task: KanbanTask, before?: number): string[] {
  return (task.feedback ?? [])
    .filter((entry) => entry.by !== TRIAGE_ACTOR && entry.note?.trim() && (before === undefined || entry.at <= before))
    .slice(-KANBAN_PROMPT_MAX_NOTES)
    .map((entry) => entry.note.trim());
}

function trimKanbanParentReportText(text: string, maxChars = 4_000): string {
  const normalized = text.trim();
  if (!normalized) return 'Completed (no result text)';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 13).trimEnd()}\n\n[truncated]`;
}

export function buildKanbanParentCompletionMessage(params: {
  task: KanbanTask;
  parentSessionKey: string;
  childSessionKey: string;
  outcome: 'completed' | 'failed';
  result?: string;
  error?: string;
}): string {
  const lines = [
    'Kanban child session completion report.',
    '',
    'Use this as context from work that ran under this root. This is a completion update, not a fresh task unless follow-up is needed.',
    '',
    `Task ID: ${params.task.id}`,
    `Title: ${params.task.title}`,
    `Parent root: ${params.parentSessionKey}`,
    `Child session: ${params.childSessionKey}`,
    `Outcome: ${params.outcome}`,
  ];

  // A run that followed the operator's review notes says so: the parent saw the task's first brief
  // only, and would otherwise read the changed result as a run that went off the brief. Only the
  // notes the run's launch instructions carried count: feedback can be PATCHed while the child runs.
  const startedAt = params.task.run?.startedAt;
  const notes = startedAt === undefined ? [] : operatorNotesFor(params.task, startedAt);
  if (notes.length > 0) {
    lines.push('', 'This run\'s instructions carried the operator\'s notes on the task, oldest first:', ...notes.map((note) => `- ${note}`));
  }

  if (params.outcome === 'completed') {
    lines.push('', 'Result:', trimKanbanParentReportText(params.result ?? 'Completed (no result text)'));
  } else {
    lines.push('', 'Error:', trimKanbanParentReportText(params.error ?? 'Child session failed'));
  }

  return lines.join('\n');
}

async function reportKanbanChildCompletionToParent(params: {
  task: KanbanTask;
  parentSessionKey: string;
  childSessionKey: string;
  outcome: 'completed' | 'failed';
  result?: string;
  error?: string;
}): Promise<void> {
  const message = buildKanbanParentCompletionMessage(params);
  const suffix = params.outcome === 'completed' ? 'done' : 'failed';

  await gatewayRpcCall('sessions.send', {
    key: params.parentSessionKey,
    message,
    idempotencyKey: `kanban-parent-report:${params.task.id}:${params.childSessionKey}:${suffix}`,
  });
}

interface RunPollOptions {
  intervalMs?: number;
  /** Checks before the run is failed as timed out. The default is 720: 60 minutes. */
  maxAttempts?: number;
  /**
   * `run.startedAt` of a run that a previous server process left going, set when a poller picks it
   * up at start-up. See {@link createRunAgeCounter}.
   */
  resumedRunStartedAt?: number;
}

/**
 * For a run a previous server process left going: its age counts against the polling limit as if
 * this poller had watched it all along, but only from the first poll that has seen its child
 * session, so a run that finished while Nerve was down is completed before the limit can fail it.
 * A poll that could not see the child (a gateway that is not answering yet) does not call the
 * returned function, and its attempts count one each as for any run. Called with the poller's
 * attempt count, it returns the count to go on from; after the first call it changes nothing.
 */
function createRunAgeCounter(resumedRunStartedAt: number | undefined, intervalMs: number) {
  let startedAt = resumedRunStartedAt;
  return (attempts: number): number => {
    if (startedAt === undefined) return attempts;
    const counted = Math.max(attempts, Math.floor((Date.now() - startedAt) / intervalMs));
    startedAt = undefined;
    return counted;
  };
}

/**
 * Whether a child session's history ends with the reply that finished its run. Assistant text
 * alone does not say so: a child that is still working writes narration too. The gateway marks the
 * final reply `__openclaw.runTerminal` for an agent it runs itself, and the model stopped on it
 * (`stopReason: 'stop'`). A Claude CLI agent's final reply carries only the stop reason. The
 * messages before it end in a tool call (`toolUse`, `tool_use`), and a run that waits on a tool
 * result or a prompt ends in a message that is not the assistant's.
 */
function endsWithFinalReply(messages: Array<Record<string, unknown>>): boolean {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return false;
  const meta = last.__openclaw as { runTerminal?: unknown } | undefined;
  return meta?.runTerminal === true || last.stopReason === 'stop';
}

function isBusySession(session: GatewaySessionSummary): boolean {
  if (session.busy || session.processing || session.hasActiveRun) return true;
  const status = runStatusWord(session);
  const agentState = String(session.agentState ?? '').toLowerCase();
  return ['running', 'thinking', 'tool_use', 'streaming', 'started', 'busy', 'working'].includes(status)
    || ['running', 'thinking', 'tool_use', 'streaming', 'busy', 'working'].includes(agentState);
}

function isTerminalSuccessSession(session: GatewaySessionSummary): boolean {
  if (isBusySession(session)) return false;
  const status = runStatusWord(session);
  const agentState = String(session.agentState ?? '').toLowerCase();
  if (status === 'done' || agentState === 'idle') return true;
  return typeof session.endedAt === 'number';
}

function sessionMentionsRunId(session: GatewaySessionSummary, runId?: string): boolean {
  if (!runId) return false;
  return [session.runId, session.currentRunId, session.latestRunId].some((value) => value === runId);
}

function hasCompletedReply(messages: Array<Record<string, unknown>>): boolean {
  if (endsWithFinalReply(messages)) return true;
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return false;
  const meta = last.__openclaw as { runTerminal?: unknown } | undefined;
  return !last.stopReason && meta?.runTerminal === undefined && getLastAssistantText([last], '') !== '';
}

/** A child's run status in lower case, as its session row or the subagent list gives it. */
function runStatusWord(row: { status?: unknown }): string {
  return String(row.status ?? '').toLowerCase();
}

/**
 * The error a child's run ended with when it did not finish, or null while it is going or once it
 * is done. Besides `failed`, a run ends `timeout` (the agent timeout), `interrupted` (a gateway
 * restart) or `killed` (a Stop on the child): without these the card kept showing Running until
 * the polling limit failed it an hour later.
 */
function unfinishedRunError(row: { status?: unknown; error?: unknown }, failedText: string): string | null {
  const status = runStatusWord(row);
  if (status === 'killed') return 'Agent run was stopped';
  if (!['error', 'failed', 'timeout', 'interrupted'].includes(status)) return null;
  if (typeof row.error === 'string' && row.error) return row.error;
  if (status === 'timeout') return 'Agent run timed out';
  if (status === 'interrupted') return 'Agent run was interrupted';
  return failedText;
}

/** Last messages of a child session on the primary path, read with the `sessions_history` tool. */
async function readPrimaryChildMessages(childSessionKey: string, limit = 3): Promise<Array<Record<string, unknown>>> {
  const histRaw = await invokeGatewayTool('sessions_history', {
    sessionKey: childSessionKey,
    limit,
  });
  return checkedHistory(parseGatewayResponse(histRaw));
}

function checkedHistory(response: { messages?: unknown; error?: unknown; ok?: unknown }): Array<Record<string, unknown>> {
  const messages = response.messages;
  if (response.error || response.ok === false || !Array.isArray(messages)
    || !messages.every(m => m && typeof m === 'object' && typeof m.role === 'string')) {
    throw new Error('Missing or malformed task history');
  }
  return messages;
}

/** Last messages of a child session on the assigned-root path, read with `sessions.get`. */
async function readFallbackChildMessages(childSessionKey: string, limit = 3): Promise<Array<Record<string, unknown>>> {
  const histResponse = await gatewayRpcCall('sessions.get', {
    key: childSessionKey,
    limit,
    includeTools: true,
  }) as { messages?: Array<Record<string, unknown>> };
  return checkedHistory(histResponse);
}

interface RunEnd {
  sessionKey: string;
  runId?: string;
  childSessionKey?: string;
  parentSessionKey?: string;
  messages?: Array<Record<string, unknown>>;
  error?: string;
  preSendCreateFailure?: boolean;
}

async function readResult(end: RunEnd, recovery?: KanbanTask['run'], retrying = false): Promise<string> {
  if (!end.childSessionKey) throw new Error('Missing child session');
  const read = end.parentSessionKey ? readFallbackChildMessages : readPrimaryChildMessages;
  const messages = end.messages ?? await read(end.childSessionKey, recovery ? 100 : 3);
  if (!recovery) return getLastAssistantText(messages);
  // The legacy tool confirmed an empty result while the original child was listed.
  if (retrying && !end.parentSessionKey && !recovery.runId && !messages.length) return getLastAssistantText([]);

  // A child can be reused. Never apply another turn's text or proposal markers.
  const exact = [];
  const timed = [];
  let turns = 0;
  for (const message of messages) {
    const at = message.timestamp;
    const duringRun = typeof at === 'number' && at >= recovery.startedAt && at <= (recovery.endedAt ?? 0);
    if (message.role === 'user' && duringRun) turns++;
    if (message.role !== 'assistant') continue;
    const meta = message.__openclaw as { runId?: unknown; runTerminal?: boolean } | undefined;
    const id = meta?.runId ?? message.runId;
    if (id && id === recovery.runId && (endsWithFinalReply([message]) || !message.stopReason && meta?.runTerminal === undefined)) {
      exact.push(message);
    } else if (!id && duringRun && endsWithFinalReply([message])) {
      timed.push(message);
    }
  }
  const replies = exact.length ? exact : turns <= 1 ? timed : [];
  const text = replies.length === 1 && getLastAssistantText(replies, '');
  if (!text) throw new Error('Missing or ambiguous original result');
  return text;
}

/** Called only after a terminal response. The store rechecks the run and commits its markers too. */
async function saveRunEnd(
  store: ReturnType<typeof getKanbanStore>, task: KanbanTask, end: RunEnd,
  text?: string, retryVersion?: number,
): Promise<KanbanTask> {
  const { sessionKey, parentSessionKey, childSessionKey, error } = end;
  const markers = text && !error ? parseKanbanMarkers(text) : [];
  const result = markers.length ? stripKanbanMarkers(text!) : text;
  const proposals: CreateProposalInput[] = [];
  for (const marker of markers) {
    const payload = validateMarkerPayload(marker.type, marker.payload);
    if (payload) proposals.push({
      type: marker.type, payload,
      sourceSessionKey: parentSessionKey ? (childSessionKey ?? sessionKey) : sessionKey,
      proposedBy: parentSessionKey ? task.assignee ?? 'operator' : `agent:${sessionKey}`,
    });
  }
  const saved = await store.completeRun(task.id, sessionKey, result, error, {
    retryVersion, parentSessionKey, childSessionKey, runId: end.runId, proposals, onApplied: stopAgentIfRunEnded,
    preSendCreateFailure: end.preSendCreateFailure,
  });
  if (parentSessionKey && childSessionKey) {
    await reportKanbanChildCompletionToParent({
      task: saved, parentSessionKey, childSessionKey, outcome: error ? 'failed' : 'completed', result, error,
    }).catch(err => console.warn('[kanban] Failed to report child completion:', err));
  }
  return saved;
}

/** Retry a terminal read independently of the run's age. A write retry retains the exact reply
 * already fetched. Missing/replaced runs stop here and in the store's atomic identity check. */
async function finishPolledRun(
  store: ReturnType<typeof getKanbanStore>, taskId: string, end: RunEnd, intervalMs: number,
) {
  let reads = 0;
  const terminalAt = Date.now();
  let failures = 0;
  let text: string | undefined;
  const retry = (error?: unknown) => {
    const delay = Math.min(intervalMs * 2 ** Math.min(failures++, 4), 60_000);
    trackTimeout(attempt, pollDelayMs(delay, error));
  };
  const attempt = async () => {
    try {
      const task = await store.getTask(taskId);
      if (task.status !== 'in-progress' || task.run?.status !== 'running' || task.run.sessionKey !== end.sessionKey) return;
      if (end.childSessionKey && task.run.childSessionKey && task.run.childSessionKey !== end.childSessionKey) return;
      if (!end.error && text === undefined && reads < 3) {
        try {
          const original = { ...task.run, runId: end.runId ?? task.run.runId, endedAt: terminalAt };
          text = await readResult(end, reads ? original : undefined, reads > 0);
        } catch (err) {
          console.warn(`[kanban] Could not fetch result for ${taskId}`, err);
          if (++reads < 3) {
            retry(err);
            return;
          }
        }
      }
      if (!end.error && text === undefined) {
        await store.completeRun(taskId, end.sessionKey, undefined, 'Result unavailable', {
          childSessionKey: end.childSessionKey, parentSessionKey: end.parentSessionKey, resultUnavailable: true,
          runId: end.runId, terminalAt,
        });
        return;
      }
      await saveRunEnd(store, task, end, text);
    } catch (err) {
      if (err instanceof TaskNotFoundError || err instanceof InvalidTransitionError) return;
      console.warn(`[kanban] Could not persist completion for ${taskId}, retrying`, err);
      retry();
    }
  };
  await attempt();
}

/**
 * Poll gateway subagents for a kanban run until it finishes, then complete the run. Only for a run
 * launched with `sessions_spawn` before unassigned tasks moved to the main agent's root, which a
 * restart picks up again.
 */
function pollSessionCompletion(
  store: ReturnType<typeof getKanbanStore>,
  taskId: string,
  identity: KanbanRunIdentity,
  { intervalMs = 5_000, maxAttempts = 720, resumedRunStartedAt }: RunPollOptions = {},
): void {
  let attempts = 0;
  const resumed = resumedRunStartedAt !== undefined;
  const countRunAge = createRunAgeCounter(resumedRunStartedAt, intervalMs);

  const poll = async () => {
    attempts++;
    if (attempts > maxAttempts) {
      console.warn(`[kanban] Polling timed out for task ${taskId} (runKey: ${identity.correlationKey})`);
      await finishPolledRun(store, taskId, { sessionKey: identity.correlationKey, error: 'Run timed out (polling limit reached)' }, intervalMs);
      return;
    }

    try {
      const task = await store.getTask(taskId);
      if (
        !task
        || task.status !== 'in-progress'
        || task.run?.status !== 'running'
        || task.run?.sessionKey !== identity.correlationKey
      ) {
        return;
      }

      const raw = await invokeGatewayTool('subagents', { action: 'list', recentMinutes: 120 });
      const parsed = parseGatewayResponse(raw);
      const active = (parsed.active ?? []) as Array<Record<string, unknown>>;
      const recent = (parsed.recent ?? []) as Array<Record<string, unknown>>;
      const all = [...active, ...recent];

      let match = findGatewayRunMatch(all, identity);
      // The history that showed the run was over, for the completion below to use
      let finalMessages: Array<Record<string, unknown>> | undefined;
      if (!match && resumed && identity.childSessionKey) {
        // The list holds every run still going and the ones that ended in the last two hours, so a
        // run that finished while Nerve was down has left it and is not running. Only a history that
        // ends with the run's final reply says so: anything else leaves the run going, and so does a
        // read that fails, which the next poll tries again.
        try {
          const messages = await readPrimaryChildMessages(identity.childSessionKey);
          if (endsWithFinalReply(messages)) {
            match = { childSessionKey: identity.childSessionKey, status: 'done' };
            finalMessages = messages;
          }
        } catch (err) {
          console.warn(`[kanban] Could not fetch history for ${identity.correlationKey}:`, err);
          trackTimeout(poll, pollDelayMs(intervalMs, err));
          return;
        }
      }
      // A resumed run's age counts once the child has been read
      attempts = countRunAge(attempts);
      if (!match) {
        trackTimeout(poll, intervalMs);
        return;
      }

      const status = match.status as string;
      const childSessionKey = typeof match.childSessionKey === 'string'
        ? match.childSessionKey
        : typeof match.sessionKey === 'string'
          ? match.sessionKey
          : typeof match.sessionId === 'string'
            ? match.sessionId
            : identity.childSessionKey;

      const error = unfinishedRunError(match, 'Agent session failed');
      if (status === 'done' || error) {
        await finishPolledRun(store, taskId, {
          sessionKey: identity.correlationKey, runId: identity.runId, childSessionKey, messages: finalMessages, error: error ?? undefined,
        }, intervalMs);
        return;
      }

      trackTimeout(poll, intervalMs);
    } catch (err) {
      if (err instanceof TaskNotFoundError) return;
      console.error(`[kanban] Poll error for task ${taskId}:`, err);
      trackTimeout(poll, pollDelayMs(intervalMs, err));
    }
  };

  trackTimeout(poll, 3_000);
}

/** Poll a task's child session under its agent root until the task finishes. */
function pollFallbackSessionCompletion(
  store: ReturnType<typeof getKanbanStore>,
  taskId: string,
  identity: KanbanFallbackRunIdentity,
  { intervalMs = 5_000, maxAttempts = 720, resumedRunStartedAt }: RunPollOptions = {},
): void {
  let attempts = 0;
  const resumed = resumedRunStartedAt !== undefined;
  let launchUnconfirmed = identity.launchUnconfirmed === true;
  let observedRunStart = resumed && !launchUnconfirmed;
  const countRunAge = createRunAgeCounter(resumedRunStartedAt, intervalMs);

  const poll = async () => {
    attempts++;
    if (attempts > maxAttempts) {
      // No acknowledgement is not a failure verdict. Leave the linked card in progress for
      // operator inspection instead of releasing it for another launch or aborting the worker.
      if (launchUnconfirmed) return;
      console.warn(`[kanban] Polling timed out for task ${taskId} (runKey: ${identity.correlationKey})`);
      await finishPolledRun(store, taskId, { sessionKey: identity.correlationKey, error: 'Run timed out (polling limit reached)' }, intervalMs);
      return;
    }

    try {
      const task = await store.getTask(taskId);
      if (
        !task
        || task.status !== 'in-progress'
        || task.run?.status !== 'running'
        || task.run?.sessionKey !== identity.correlationKey
      ) {
        return;
      }

      const storedChildKey = task.run?.childSessionKey ?? task.run?.sessionId ?? identity.childSessionKey;
      // Read pages until the target child is found so gateways with >200 active sessions do not
      // truncate after page 1.
      const sessions = await listPollSessions<GatewaySessionSummary>((listed) => (
        storedChildKey
          ? listed.some((candidate) => getSessionKey(candidate) === storedChildKey)
          : resumed
            ? pickSpawnedChildSession(listed, identity, true) !== null
            : listed.some((candidate) => {
              const key = getSessionKey(candidate);
              return Boolean(
                key
                && isFallbackChildSession(key, identity.parentSessionKey)
                && !identity.knownSessionKeysBefore.includes(key)
                && candidate.label === identity.expectedChildLabel,
              );
            })
      ));

      let activeSessionKey = storedChildKey;
      if (!activeSessionKey) {
        const spawned = pickSpawnedChildSession(sessions, identity, resumed);
        const spawnedSessionKey = spawned ? getSessionKey(spawned) : null;
        if (spawnedSessionKey) {
          activeSessionKey = spawnedSessionKey;
          try {
            await store.attachRunIdentifiers(taskId, identity.correlationKey, {
              childSessionKey: spawnedSessionKey,
              runId: identity.runId,
              launchUnconfirmed,
            });
          } catch (err) {
            console.warn(`[kanban] Failed to attach spawned child session for task ${taskId}:`, err);
          }
        }
      }

      if (!activeSessionKey) {
        // No child to read: the list has been read and has none
        attempts = countRunAge(attempts);
        trackTimeout(poll, intervalMs);
        return;
      }

      let session = sessions.find((candidate) => getSessionKey(candidate) === activeSessionKey);
      // The history that showed the run was over, for the completion below to use
      let finalMessages: Array<Record<string, unknown>> | undefined;
      if (launchUnconfirmed) {
        const reportedIds = [session?.runId, session?.currentRunId, session?.latestRunId].filter(Boolean);
        const showsRun = session && (sessionMentionsRunId(session, identity.runId)
          || (!reportedIds.length && isBusySession(session))
          || ((!identity.runId || !reportedIds.length) && unfinishedRunError(session, 'Session failed')));
        if (!showsRun) {
          // An idle, empty child (or absent row) does not establish acceptance. Only a final
          // reply for this launch in its freshly created child can prove it already finished.
          const messages = await readFallbackChildMessages(activeSessionKey);
          const last = messages.at(-1);
          const replyRunId = (last?.__openclaw as { runId?: unknown } | undefined)?.runId ?? last?.runId;
          const conflictingRun = replyRunId && identity.runId
            ? replyRunId !== identity.runId
            : reportedIds.length > 0 && !reportedIds.some((id) => id === replyRunId);
          if (!endsWithFinalReply(messages) || conflictingRun) {
            attempts = countRunAge(attempts);
            trackTimeout(poll, intervalMs);
            return;
          }
          session = { sessionKey: activeSessionKey, status: 'done' };
          finalMessages = messages;
        }
        // A terminal reply goes straight to finishPolledRun, which retains it across write retries.
        if (!finalMessages && !await store.attachRunIdentifiers(taskId, identity.correlationKey, { launchUnconfirmed: false })) return;
        launchUnconfirmed = false;
        observedRunStart = true;
      } else if (!session && resumed) {
        // The list is a window of recent sessions: a run that finished before it has left it, and
        // the pages above did not have the child. Only a history that ends with the run's final
        // reply says the run is over: anything else leaves the run going, and so does a read that
        // fails, which the next poll tries again.
        try {
          const messages = await readFallbackChildMessages(activeSessionKey);
          if (endsWithFinalReply(messages)) {
            session = { sessionKey: activeSessionKey, status: 'done' };
            finalMessages = messages;
          }
        } catch (err) {
          console.warn(`[kanban] Could not fetch history for ${activeSessionKey}:`, err);
          trackTimeout(poll, pollDelayMs(intervalMs, err));
          return;
        }
      }
      // A resumed run's age counts once the child has been read
      attempts = countRunAge(attempts);
      if (!session) {
        trackTimeout(poll, intervalMs);
        return;
      }

      const busy = isBusySession(session);
      if (busy || sessionMentionsRunId(session, identity.runId)) {
        observedRunStart = true;
      }

      const error = unfinishedRunError(session, 'Session failed');
      if (error) {
        await finishPolledRun(store, taskId, {
          sessionKey: identity.correlationKey,
          runId: identity.runId,
          childSessionKey: activeSessionKey,
          // Stop is already known to the operator. Do not wake the parent agent.
          parentSessionKey: runStatusWord(session) === 'killed' ? undefined : identity.parentSessionKey,
          messages: finalMessages,
          error,
        }, intervalMs);
        return;
      }

      const explicitDone = runStatusWord(session) === 'done' || typeof session.endedAt === 'number';
      if (explicitDone && !busy) {
        observedRunStart = true;
      }

      const done = isTerminalSuccessSession(session);
      if (done && !observedRunStart) {
        // A freshly created child session can look idle before sessions.send flips it busy.
        // Confirm via child history that the run actually produced a final reply before completing.
        try {
          const messages = await readFallbackChildMessages(activeSessionKey);
          if (hasCompletedReply(messages)) {
            observedRunStart = true;
            finalMessages = messages;
          }
        } catch (err) {
          console.warn(`[kanban] Could not check history for idle child ${activeSessionKey}:`, err);
          trackTimeout(poll, pollDelayMs(intervalMs, err));
          return;
        }
      }

      if (done && observedRunStart) {
        await finishPolledRun(store, taskId, {
          sessionKey: identity.correlationKey,
          runId: identity.runId,
          childSessionKey: activeSessionKey,
          parentSessionKey: identity.parentSessionKey,
          messages: finalMessages,
        }, intervalMs);
        return;
      }

      trackTimeout(poll, intervalMs);
    } catch (err) {
      if (err instanceof TaskNotFoundError) return;
      console.error(`[kanban] Poll error for task ${taskId}:`, err);
      trackTimeout(poll, pollDelayMs(intervalMs, err));
    }
  };

  trackTimeout(poll, 3_000);
}

// ── Resuming runs after a restart ────────────────────────────────────

/** Runs already picked up in this process, so the start-up code running twice does not poll one twice. */
const resumedRunKeys = new Set<string>();

/**
 * Pick up the runs a previous server process left going.
 *
 * The pollers live in memory, so after a restart nothing watched a task whose run was still marked
 * running, and the card stayed in In Progress for good. This starts the poller the execute route
 * would have started, from the identifiers the store kept: the agent-root one for a run under an
 * agent root, the subagent one for an older `sessions_spawn` run. Each poller reads the run's child
 * session before the polling limit counts its age, so a run that finished while Nerve was down
 * completes with its result.
 *
 * Call it once at start-up. It only schedules the pollers, so it does not wait for the gateway,
 * and it never rejects. Returns how many runs it picked up.
 */
export async function resumeKanbanRuns(): Promise<number> {
  try {
    const store = getKanbanStore();
    const items = await store.runningTasks();

    let resumed = 0;
    for (const task of items) {
      const run = task.run;
      if (run?.status !== 'running' || resumedRunKeys.has(run.sessionKey)) continue;
      resumedRunKeys.add(run.sessionKey);
      resumed += 1;

      const childSessionKey = run.childSessionKey ?? run.sessionId;
      // A `kanban-root:` run is a child of an agent root: the assignee's, or the main agent's for an
      // unassigned task. Any other run was launched with sessions_spawn before unassigned tasks moved to the main root.
      const parentSessionKey = storedRoot(task);
      if (parentSessionKey) {
        pollFallbackSessionCompletion(store, task.id, {
          correlationKey: run.sessionKey,
          parentSessionKey,
          childSessionKey,
          expectedChildLabel: run.sessionKey.replace(/^kanban-root:/, ''),
          knownSessionKeysBefore: [parentSessionKey],
          runId: run.runId,
          launchUnconfirmed: run.launchUnconfirmed || (!childSessionKey && !run.runId),
        }, { resumedRunStartedAt: run.startedAt });
      } else {
        pollSessionCompletion(store, task.id, {
          correlationKey: run.sessionKey,
          childSessionKey,
          runId: run.runId,
        }, { resumedRunStartedAt: run.startedAt });
      }
    }

    if (resumed > 0) {
      console.log(`[kanban] Picked up ${resumed} task run(s) the previous server left running`);
    }
    return resumed;
  } catch (err) {
    console.warn('[kanban] Could not resume running tasks:', err);
    return 0;
  }
}

// ── Zod schemas ──────────────────────────────────────────────────────

const taskStatusSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Status key must be lowercase-kebab-case (e.g. "in-progress", "blocked")');
const taskPrioritySchema = z.enum(['critical', 'high', 'normal', 'low']);
const taskActorSchema = z.union([
  z.literal('operator'),
  z.string().regex(/^agent:.+$/),
]) as z.ZodType<TaskActor>;
const thinkingSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'adaptive',
  'max',
  'ultra',
]);

/** The longest result a reject keeps: `rejectTask`'s 4,000 characters and its "[truncated]" marker. */
const FEEDBACK_RESULT_MAX_CHARS = 4_000 + '\n\n[truncated]'.length;

const feedbackSchema = z.object({
  at: z.number(),
  by: taskActorSchema,
  note: z.string(),
  // A reject keeps the result it sent back; a client that resends feedback must not drop it, nor
  // store a longer one than a reject can
  result: z.string().max(FEEDBACK_RESULT_MAX_CHARS).optional(),
});

const runLinkSchema = z.object({
  sessionKey: z.string(),
  childSessionKey: z.string().optional(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  status: z.enum(['running', 'done', 'error', 'aborted']),
  error: z.string().optional(),
});

const prerequisiteIds = z.array(z.string().min(1).max(200)).max(50).optional();

const createTaskSchema = z.object({
  prerequisiteIds,
  title: z.string().min(1).max(500),
  description: z.string().max(10_000).optional(),
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  createdBy: taskActorSchema.default('operator'),
  sourceSessionKey: z.string().max(500).optional(),
  assignee: taskActorSchema.optional(),
  labels: z.array(z.string().max(100)).max(50).default([]),
  model: z.string().max(200).optional(),
  thinking: thinkingSchema.optional(),
  dueAt: z.number().optional(),
  estimateMin: z.number().min(0).optional(),
});

const updateTaskSchema = z.object({
  prerequisiteIds,
  creationId: z.string().uuid().nullable().optional(),
  prerequisiteCreations: z.array(z.object({
    id: z.string().min(1).max(200),
    creationId: z.string().uuid().nullable(),
  })).max(50).optional(),
  version: z.number().int().min(1),
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(10_000).optional().nullable(),
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  assignee: taskActorSchema.optional().nullable(),
  labels: z.array(z.string().max(100)).max(50).optional(),
  model: z.string().max(200).optional().nullable(),
  thinking: thinkingSchema.optional().nullable(),
  dueAt: z.number().optional().nullable(),
  estimateMin: z.number().min(0).optional().nullable(),
  actualMin: z.number().min(0).optional().nullable(),
  result: z.string().max(50_000).optional().nullable(),
  resultAt: z.number().optional().nullable(),
  run: runLinkSchema.optional().nullable(),
  feedback: z.array(feedbackSchema).optional(),
});

const reorderSchema = z.object({
  version: z.number().int().min(1),
  targetStatus: taskStatusSchema,
  targetIndex: z.number().int().min(0),
  anchor: z.object({ id: z.string().min(1), side: z.enum(['before', 'after']) }).optional(),
});

const columnSchema = z.object({
  key: taskStatusSchema,
  title: z.string().min(1).max(100),
  visible: z.boolean(),
});

function isAssignable(assignee: TaskActor): boolean {
  try {
    return canonicalizeKanbanAssignee(assignee) !== undefined;
  } catch {
    return false;
  }
}

const triageRuleSchema = z.object({
  pattern: z.string().min(1).max(500),
  not: z.array(z.string().min(1).max(500)).max(20).optional(),
  // A rule nobody can be assigned by would be passed over, and its cards would go to a later rule
  assignee: taskActorSchema.refine(isAssignable, { message: 'must be operator or an agent other than agent:main' }),
  why: z.string().max(300).optional(),
}).refine((rule) => isValidTriagePatterns(rule.pattern, rule.not), {
  message: 'pattern and not guards must be valid, bounded regular expressions: at most one open wildcard such as .*, or two after a leading ^',
});

const triageSchema = z.object({
  rules: z.array(triageRuleSchema).max(200).optional(),
  autoAssignOnCreate: z.boolean().optional(),
  sweepMaxPerRun: z.number().int().min(1).max(200).optional(),
  duplicateLabels: z.boolean().optional(),
});

const configSchema = z.object({
  columns: z.array(columnSchema).min(1).max(10).optional(),
  defaults: z.object({
    status: taskStatusSchema,
    priority: taskPrioritySchema,
  }).optional(),
  proposalPolicy: z.enum(['confirm', 'auto']).optional(),
  defaultModel: z.string().max(100).optional(),
  defaultThinking: z.string().max(20).optional(),
  triage: triageSchema.optional(),
});

const triageSweepSchema = z.object({
  apply: z.boolean().optional(),
  max: z.number().int().min(1).max(200).optional(),
});

// ── Proposal schemas ─────────────────────────────────────────────────

const proposalStatusSchema = z.enum(['pending', 'approved', 'rejected']);

const proposalCreatePayloadSchema = z.object({
  title: z.string().min(1).max(500),
  description: z.string().max(10_000).optional(),
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  assignee: taskActorSchema.optional(),
  labels: z.array(z.string().max(100)).max(50).optional(),
  model: z.string().max(200).optional(),
  thinking: thinkingSchema.optional(),
  dueAt: z.number().optional(),
  estimateMin: z.number().min(0).optional(),
});

const proposalUpdatePayloadSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(10_000).optional(),
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  assignee: taskActorSchema.optional(),
  labels: z.array(z.string().max(100)).max(50).optional(),
  result: z.string().max(50_000).optional(),
});

const createProposalSchema = z.object({
  type: z.enum(['create', 'update']),
  payload: z.record(z.string(), z.unknown()),
  sourceSessionKey: z.string().max(500).optional(),
  proposedBy: taskActorSchema.default('operator'),
});

const rejectProposalSchema = z.object({
  reason: z.string().max(5000).optional(),
});

function validateMarkerPayload(
  type: 'create' | 'update',
  payload: unknown,
): Record<string, unknown> | null {
  const schema = type === 'create' ? proposalCreatePayloadSchema : proposalUpdatePayloadSchema;
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    console.warn(`[kanban] Skipping invalid ${type} proposal marker: ${details}`);
    return null;
  }
  return parsed.data;
}

// ── Workflow schemas ─────────────────────────────────────────────────

const executeSchema = z.object({
  creationId: z.string().uuid().nullable().optional(),
  version: z.number().int().positive().optional(),
  model: z.string().max(200).optional(),
  thinking: thinkingSchema.optional(),
});

const approveSchema = z.object({
  note: z.string().max(5000).optional(),
  /** The task version the operator reviewed; a task changed since answers 409 and stays in review. */
  version: z.number().int().positive().optional(),
});

const rejectSchema = z.object({
  note: z.string().min(1).max(5000),
  version: z.number().int().positive().optional(),
  /** Starts the task's agent on the note in the same request. */
  start: z.boolean().optional(),
});

const deleteQuerySchema = z.object({
  /** The version of the task the operator saw; a task changed since stays on the board. */
  version: z.coerce.number().int().positive().optional(),
});

const abortSchema = z.object({
  expectedRunKey: z.string().min(1).optional(),
  note: z.string().max(5000).optional(),
});

// ── Helpers ──────────────────────────────────────────────────────────

function parseArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  // Each item might be comma-separated (e.g. "todo,backlog")
  return items.flatMap((s) => s.split(',').map((v) => v.trim()).filter(Boolean));
}

// ── Routes ───────────────────────────────────────────────────────────

/** One board revision spans both collections. A validator only covers one view, query and offset. */
function boardValidator(c: Context, url: URL) {
  const key = createHash('sha256').update(url.pathname + url.search).digest('hex');
  const prefix = `"${key}.`;
  // Compression can change the response bytes while keeping the same board
  // revision. Accept the weak tag Hono returns for gzip and older strong tags.
  const header = c.req.header('If-None-Match')?.trim() ?? '';
  const revisions = new Set<string>();
  if (header === '*') revisions.add('*');
  for (const match of header.matchAll(/(?:^|,)\s*(?:W\/)?("[^"]*")\s*(?=,|$)/g)) {
    const tag = match[1]!;
    if (tag.startsWith(prefix)) revisions.add(tag.slice(prefix.length, -1));
  }
  return {
    knownRevision: revisions,
    stamp(revision: string) {
      c.header('Cache-Control', 'private, no-store');
      c.header('ETag', `W/${prefix}${revision}"`);
      c.header('X-Kanban-Revision', revision);
    },
  };
}

// GET /api/kanban/tasks
app.get('/api/kanban/tasks', rateLimitPolling, async (c) => {
  const store = getKanbanStore();
  const url = new URL(c.req.url);

  const status = parseArray(url.searchParams.getAll('status').length > 0
    ? url.searchParams.getAll('status')
    : url.searchParams.get('status[]') ? url.searchParams.getAll('status[]') : undefined,
  ) as TaskStatus[];

  const priority = parseArray(url.searchParams.getAll('priority').length > 0
    ? url.searchParams.getAll('priority')
    : url.searchParams.get('priority[]') ? url.searchParams.getAll('priority[]') : undefined,
  ) as TaskPriority[];

  const assignee = url.searchParams.get('assignee') || undefined;
  const labels = url.searchParams.getAll('label').filter(Boolean);
  const q = url.searchParams.get('q') || undefined;
  const limitParam = url.searchParams.get('limit');
  const offsetParam = url.searchParams.get('offset');
  let limit: number | undefined;
  let offset: number | undefined;
  if (limitParam !== null && limitParam !== '') {
    const parsedLimit = Number(limitParam);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
      return c.json({ error: 'validation_error', details: 'limit must be a positive integer' }, 400);
    }
    limit = parsedLimit;
  }
  if (offsetParam !== null && offsetParam !== '') {
    const parsedOffset = Number(offsetParam);
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
      return c.json({ error: 'validation_error', details: 'offset must be a non-negative integer' }, 400);
    }
    offset = parsedOffset;
  }

  const validator = boardValidator(c, url);
  const { revision, result, config } = await store.readTaskPage(
    { status, priority, assignee, labels, q, limit, offset }, validator.knownRevision,
  );
  validator.stamp(revision);
  if (!result) return c.body(null, 304);
  if (url.searchParams.get('view') === 'board') {
    // The drawer fetches the complete task by id before allowing editing. Never put a shortened
    // description in the editable field. Desk's evidence and timeline still request full results.
    const items = result.items.map(task => ({
      ...task, summary: true, descriptionPreview: task.description?.slice(0, 180),
      description: undefined, result: undefined, feedback: [],
    }));
    return c.json({ ...result, items, config: result.offset === 0 ? config : undefined });
  }
  return c.json(result);
});

// GET /api/kanban/tasks/:id
app.get('/api/kanban/tasks/:id', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  try {
    const task = await store.getTask(id);
    return c.json(task);
  } catch (err) {
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found' }, 404);
    }
    throw err;
  }
});

// POST /api/kanban/tasks
app.post('/api/kanban/tasks', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = createTaskSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const task = await store.createTask(parsed.data);
    const triaged = await triageOnCreate(store, task);
    return c.json(triaged ?? task, 201);
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    throw err;
  }
});

const STOP_UNCONFIRMED = 'Nerve could not confirm that the agent stopped. It may still be working: check its chat before you run this task again.';

/**
 * Ask the gateway to stop one child session, the same chat.abort the app's Stop sends. A request
 * only: it is not awaited. A failure is logged and shown on the ended run (`runKey`), because the
 * card has already left In Progress. Does nothing without a session key.
 */
function requestChildStop(childSessionKey: string | undefined, taskId: string, runKey: string, runId?: string): void {
  if (!childSessionKey) return;
  void gatewayRpcCall('chat.abort', { sessionKey: childSessionKey, runId }, 5_000).catch(async (err) => {
    console.warn(`[kanban] Could not stop agent session ${childSessionKey} for task ${taskId}:`, err);
    await getKanbanStore().markStopUnconfirmed(taskId, runKey, STOP_UNCONFIRMED);
  }).catch((err) => {
    console.error(`[kanban] Could not record the unconfirmed stop of task ${taskId}:`, err);
  });
}

/**
 * Stop the agent behind a run the store has just ended, the same chat.abort the app's Stop sends.
 * Best effort and not awaited: the board has already changed, and a slow or down gateway must not
 * hold up the answer. `task` is the stored result, whose run carries the latest child session key.
 */
function stopAgentOfRun(task: KanbanTask): void {
  if (task.run) requestChildStop(task.run.childSessionKey, task.id, task.run.sessionKey, task.run.runId);
}

/** A PATCH, reorder or applied update proposal that ended a running run by changing its card's status stops the agent too. */
function stopAgentIfRunEnded(before: KanbanTask, after: KanbanTask): void {
  if (before.run?.status === 'running' && after.run?.status === 'aborted') stopAgentOfRun(after);
}

/**
 * Create a proposal. An update the board applies at once (auto policy) may end a run, as an
 * approval does, so the agent is stopped then. Every route-side caller goes through here, the
 * marker consumers included: a marker in one task's result can move another task.
 */
async function createProposalAndStopAgent(
  store: ReturnType<typeof getKanbanStore>,
  input: CreateProposalInput,
): Promise<KanbanProposal> {
  const { proposal, task, previous } = await store.createProposalWithTask(input);
  if (previous && task) stopAgentIfRunEnded(previous, task);
  return proposal;
}

// PATCH /api/kanban/tasks/:id
app.patch('/api/kanban/tasks/:id', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = updateTaskSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  const { version, creationId, prerequisiteCreations, ...rawPatch } = parsed.data;

  // Convert nulls to undefined for optional clearing
  const cleanPatch = Object.fromEntries(
    Object.entries(rawPatch)
      .filter(([k, v]) => k !== 'run' && v !== undefined)
      .map(([k, v]) => [k, v === null ? undefined : v]),
  ) as Record<string, unknown>;

  try {
    const before = await store.getTask(id);
    const updated = await store.updateTask(id, version, cleanPatch, undefined, { creationId, prerequisiteCreations });
    stopAgentIfRunEnded(before, updated);
    return c.json(updated);
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    if (err instanceof VersionConflictError) {
      return c.json({
        error: 'version_conflict',
        serverVersion: err.serverVersion,
        latest: err.latest,
      }, 409);
    }
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    throw err;
  }
});

// DELETE /api/kanban/tasks/:id
app.delete('/api/kanban/tasks/:id', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  // Older windows send none, and delete the task as it is now
  const parsed = deleteQuerySchema.safeParse({ version: c.req.query('version') });
  if (!parsed.success) {
    return c.json({ error: 'validation_error', details: 'version: Expected a whole number above 0' }, 400);
  }

  try {
    const deleted = await store.deleteTask(id, 'operator', parsed.data.version);
    if (deleted.run?.status === 'running') {
      stopAgentOfRun(deleted);
    }
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof VersionConflictError) {
      return c.json({
        error: 'version_conflict',
        details: 'The task changed meanwhile, so it was not deleted.',
        serverVersion: err.serverVersion,
        latest: err.latest,
      }, 409);
    }
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    throw err;
  }
});

// POST /api/kanban/tasks/:id/reorder
app.post('/api/kanban/tasks/:id/reorder', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = reorderSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const before = await store.getTask(id);
    const task = await store.reorderTask(
      id,
      parsed.data.version,
      parsed.data.targetStatus,
      parsed.data.targetIndex,
      'operator',
      parsed.data.anchor,
    );
    stopAgentIfRunEnded(before, task);
    return c.json(task);
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    if (err instanceof VersionConflictError) {
      return c.json({
        error: err.message,
        ...(err.message === 'anchor_changed' ? { details: 'The neighboring card moved. Refresh the board and try again.' } : {}),
        serverVersion: err.serverVersion,
        latest: err.latest,
      }, 409);
    }
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    throw err;
  }
});

// GET /api/kanban/config
app.get('/api/kanban/config', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const config = await store.getConfig();
  return c.json(config);
});

// PUT /api/kanban/config
app.put('/api/kanban/config', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = configSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const config = await store.updateConfig(parsed.data);
    return c.json(config);
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    throw err;
  }
});

// ── Triage ───────────────────────────────────────────────────────────

/**
 * Auto-assign a freshly created task when the board opts into triage and the
 * title matches a rule. Best effort: any failure returns the untouched task.
 */
async function triageOnCreate(store: ReturnType<typeof getKanbanStore>, task: KanbanTask): Promise<KanbanTask | undefined> {
  try {
    const decision = createTriageOf(task, await store.getConfig());
    if (!decision) return undefined;
    return await store.updateTask(
      task.id,
      task.version,
      {
        assignee: decision.assignee,
        labels: decision.labels,
        feedback: [...task.feedback, { at: Date.now(), by: TRIAGE_ACTOR, note: decision.note }],
      },
      TRIAGE_ACTOR,
    );
  } catch {
    return undefined;
  }
}

/** Read every card on the board: listTasks clamps one page to 200 items. */
async function readAllKanbanTasks(store: ReturnType<typeof getKanbanStore>): Promise<KanbanTask[]> {
  const items: KanbanTask[] = [];
  for (let offset = 0; ;) {
    const page = await store.listTasks({ limit: 200, offset });
    items.push(...page.items);
    if (!page.hasMore || page.items.length === 0) break;
    offset += page.items.length;
  }
  return items;
}

// POST /api/kanban/triage/sweep
app.post('/api/kanban/triage/sweep', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = triageSweepSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  const config = await store.getConfig();
  const triage = triageConfigOf(config);
  if (!triage) {
    return c.json({ error: 'triage_disabled', details: 'Set triage in the board config (PUT /api/kanban/config) to enable the sweep.' }, 409);
  }
  const effective: typeof triage = { ...triage, rules: loadTriageRules(config), sweepMaxPerRun: parsed.data.max ?? triage.sweepMaxPerRun };
  // Read the complete board: listTasks clamps a page to 200 items, so follow
  // hasMore until every card has been seen before planning anything.
  const items = await readAllKanbanTasks(store);
  const plan = planSweep(items, effective);
  // An id is free again once its card is deleted, and a new card starts at the
  // same version, so every write below names the creation it was planned for.
  const plannedCreations = new Map(items.map((item) => [item.id, item.creationId ?? null]));

  if (!parsed.data.apply) {
    return c.json({ plan, applied: null });
  }

  const applied: {
    assignments: Array<{ id: string; to: string }>;
    duplicates: Array<{ id: string; of: string }>;
    cleanups: Array<{ id: string; removed: string[] }>;
    skipped: string[];
  } = {
    assignments: [],
    duplicates: [],
    cleanups: [],
    skipped: [],
  };
  for (const assignment of plan.assignments) {
    try {
      const task = await store.getTask(assignment.id);
      // Revalidate against the fresh card: planning ran on an earlier snapshot,
      // so a card that was assigned, started, moved to a protected status or
      // renamed since then is skipped instead of overwritten.
      if (task.assignee || isAssignmentDismissed(task) || task.run?.status === 'running' || !isTriageable(task)) {
        applied.skipped.push(assignment.id);
        continue;
      }
      const rule = matchRule(effective.rules ?? [], task.title);
      if (!rule || rule.assignee !== assignment.to) {
        applied.skipped.push(assignment.id);
        continue;
      }
      if (task.labels.length >= MAX_LABELS) {
        applied.skipped.push(assignment.id);
        continue;
      }
      const labels = [...task.labels, TRIAGE_LABEL];
      const note = `Nerve triage: auto-assigned via sweep — ${assignment.rule}. Clear the assignee to undo.`;
      await store.updateTask(
        assignment.id,
        task.version,
        { assignee: assignment.to, labels, feedback: [...task.feedback, { at: Date.now(), by: TRIAGE_ACTOR, note }] },
        TRIAGE_ACTOR,
        { creationId: plannedCreations.get(assignment.id) },
      );
      applied.assignments.push({ id: assignment.id, to: assignment.to });
    } catch (err) {
      if (err instanceof VersionConflictError || err instanceof TaskNotFoundError) applied.skipped.push(assignment.id);
      else throw err;
    }
  }
  for (const duplicate of plan.duplicates) {
    try {
      const task = await store.getTask(duplicate.id);
      let twin: KanbanTask | undefined;
      try {
        twin = await store.getTask(duplicate.of);
      } catch (err) {
        if (!(err instanceof TaskNotFoundError)) throw err;
      }
      const stillDuplicate = !!twin &&
        twin.id !== task.id &&
        (twin.creationId ?? null) === plannedCreations.get(twin.id) &&
        !isEnded(twin) &&
        normalizeTitle(twin.title) === normalizeTitle(task.title) &&
        (twin.createdAt < task.createdAt || (twin.createdAt === task.createdAt && twin.id.localeCompare(task.id) < 0));
      if (task.run?.status === 'running' || !isTriageable(task) || !stillDuplicate || isDuplicateDismissed(task, duplicate.of)) {
        applied.skipped.push(duplicate.id);
        continue;
      }
      const label = duplicateLabel(duplicate.of);
      // Drop stale duplicate labels while setting the current canonical label.
      const stale = staleDuplicateLabels(task, duplicate.of);
      const added = task.labels.includes(label) ? [] : [label];
      if (added.length === 0 && stale.length === 0) continue;
      const nextLabels = [...task.labels.filter((existing) => !stale.includes(existing)), ...added];
      if (nextLabels.length > MAX_LABELS) {
        applied.skipped.push(duplicate.id);
        continue;
      }
      const undo = [
        ...added.map((name) => `remove ${name}`),
        ...(stale.length > 0 ? [`re-add ${stale.join(', ')}`] : []),
      ];
      const note = `Nerve triage: possible duplicate of '${duplicate.ofTitle}' (${duplicate.of}).` +
        (undo.length > 0 ? ` Undo: ${undo.join('; ')}.` : '');
      await store.updateTask(
        duplicate.id,
        task.version,
        {
          labels: nextLabels,
          triageLabels: recordTriageLabels(task, added, stale),
          feedback: [...task.feedback, { at: Date.now(), by: TRIAGE_ACTOR, note }],
        },
        TRIAGE_ACTOR,
        { creationId: plannedCreations.get(duplicate.id) },
      );
      applied.duplicates.push({ id: duplicate.id, of: duplicate.of });
    } catch (err) {
      if (err instanceof VersionConflictError || err instanceof TaskNotFoundError) applied.skipped.push(duplicate.id);
      else throw err;
    }
  }
  // Re-read the board for cleanups: a twin can appear between planning and
  // the write, which turns a "stale" marker into the current canonical one.
  const cleanupItems = plan.cleanups.length > 0 ? await readAllKanbanTasks(store) : [];
  // Index the refreshed board once by normalized title; each cleanup then
  // checks its fresh target without rescanning and re-normalizing every card.
  const cleanupByTitle = new Map<string, KanbanTask[]>();
  for (const item of cleanupItems) {
    if (isEnded(item)) continue;
    const norm = normalizeTitle(item.title);
    if (!norm) continue;
    const group = cleanupByTitle.get(norm);
    if (group) group.push(item);
    else cleanupByTitle.set(norm, [item]);
  }
  for (const cleanup of plan.cleanups) {
    try {
      const task = await store.getTask(cleanup.id);
      if (task.run?.status === 'running' || !isTriageable(task)) {
        applied.skipped.push(cleanup.id);
        continue;
      }
      const norm = normalizeTitle(task.title);
      // The fresh card itself plus any non-ended twin from the refreshed board;
      // a card missing from that snapshot is still matched against itself.
      const twins = norm ? (cleanupByTitle.get(norm) ?? []).filter((other) => other.id !== task.id) : [];
      const members = [task, ...twins]
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const currentCanonicalId = members[0] && members[0].id !== cleanup.id ? members[0].id : undefined;
      if (currentCanonicalId !== cleanup.canonicalId) {
        applied.skipped.push(cleanup.id);
        continue;
      }
      // Recompute stale labels against the fresh card so a concurrent label
      // edit is never clobbered; only duplicate markers not naming the current
      // canonical are removed.
      const stale = staleDuplicateLabels(task, currentCanonicalId);
      const keep = task.labels.filter((label) => !stale.includes(label));
      if (stale.length === 0) continue;
      const note = `Nerve triage: removed obsolete duplicate labels: ${stale.join(', ')}. Re-add them to undo.`;
      await store.updateTask(
        cleanup.id,
        task.version,
        {
          labels: keep,
          triageLabels: recordTriageLabels(task, [], stale),
          feedback: [...task.feedback, { at: Date.now(), by: TRIAGE_ACTOR, note }],
        },
        TRIAGE_ACTOR,
        { creationId: plannedCreations.get(cleanup.id) },
      );
      applied.cleanups.push({ id: cleanup.id, removed: stale });
    } catch (err) {
      if (err instanceof VersionConflictError || err instanceof TaskNotFoundError) applied.skipped.push(cleanup.id);
      else throw err;
    }
  }
  return c.json({ plan, applied });
});

// ── Proposal routes ──────────────────────────────────────────────────

// GET /api/kanban/proposals
app.get('/api/kanban/proposals', rateLimitPolling, async (c) => {
  const store = getKanbanStore();
  const url = new URL(c.req.url);
  const statusParam = url.searchParams.get('status') as ProposalStatus | null;

  // Validate status param if provided
  if (statusParam) {
    const parsed = proposalStatusSchema.safeParse(statusParam);
    if (!parsed.success) {
      return c.json({ error: 'validation_error', details: 'Invalid status filter' }, 400);
    }
  }

  const validator = boardValidator(c, url);
  const { revision, proposals } = await store.readProposalList(statusParam ?? undefined, validator.knownRevision);
  validator.stamp(revision);
  if (!proposals) return c.body(null, 304);
  return c.json({ proposals });
});

// POST /api/kanban/proposals
app.post('/api/kanban/proposals', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = createProposalSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  const { type, payload, sourceSessionKey, proposedBy } = parsed.data;

  // Validate payload against type-specific schema
  let safePayload: Record<string, unknown>;
  if (type === 'create') {
    const payloadParsed = proposalCreatePayloadSchema.safeParse(payload);
    if (!payloadParsed.success) {
      return c.json({
        error: 'validation_error',
        details: payloadParsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      }, 400);
    }
    safePayload = payloadParsed.data;
  } else {
    const payloadParsed = proposalUpdatePayloadSchema.safeParse(payload);
    if (!payloadParsed.success) {
      return c.json({
        error: 'validation_error',
        details: payloadParsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      }, 400);
    }
    safePayload = payloadParsed.data;
    // Validate that referenced task exists
    try {
      await store.getTask(safePayload.id as string);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        return c.json({ error: 'not_found', details: `Referenced task not found: ${safePayload.id}` }, 404);
      }
      throw err;
    }
  }

  try {
    const proposal = await createProposalAndStopAgent(store, { type, payload: safePayload, sourceSessionKey, proposedBy });
    return c.json(proposal, 201);
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    throw err;
  }
});

// POST /api/kanban/proposals/:id/approve
app.post('/api/kanban/proposals/:id/approve', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  try {
    const { proposal, task, previous } = await store.approveProposal(id);
    if (previous) stopAgentIfRunEnded(previous, task);
    return c.json({ proposal, task });
  } catch (err) {
    const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
    if (invalidStatusResponse) return invalidStatusResponse;
    if (err instanceof ProposalNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    if (err instanceof ProposalAlreadyResolvedError) {
      return c.json({ error: 'already_resolved', proposal: err.proposal }, 409);
    }
    if (err instanceof TaskNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    throw err;
  }
});

// POST /api/kanban/proposals/:id/reject
app.post('/api/kanban/proposals/:id/reject', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = rejectProposalSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const proposal = await store.rejectProposal(id, parsed.data.reason);
    return c.json({ proposal });
  } catch (err) {
    if (err instanceof ProposalNotFoundError) {
      return c.json({ error: 'not_found', details: err.message }, 404);
    }
    if (err instanceof ProposalAlreadyResolvedError) {
      return c.json({ error: 'already_resolved', proposal: err.proposal }, 409);
    }
    throw err;
  }
});

// ── Workflow helpers ──────────────────────────────────────────────────

function handleInvalidTaskStatusError(c: Context, err: unknown) {
  if (err instanceof InvalidPrerequisiteError) {
    return c.json({ error: 'validation_error', details: err.message }, 400);
  }
  if (err instanceof InvalidTaskStatusError) {
    return c.json({
      error: 'validation_error',
      details: `status: Unknown status "${err.status}"`,
      allowed: err.allowed,
    }, 400);
  }
  if (err instanceof InvalidKanbanAssigneeError) {
    return c.json({
      error: 'validation_error',
      details: err.message,
    }, 400);
  }
  if (err instanceof InvalidBoardConfigError) {
    return c.json({
      error: 'validation_error',
      details: err.details,
      statuses: err.statuses,
    }, 400);
  }
  return null;
}

function handleWorkflowError(c: Context, err: unknown) {
  const invalidStatusResponse = handleInvalidTaskStatusError(c, err);
  if (invalidStatusResponse) return invalidStatusResponse;
  if (err instanceof InvalidTransitionError) {
    return c.json({
      error: 'invalid_transition',
      from: err.from,
      to: err.to,
      // The app shows `details`, as for every other error
      details: err.message,
      message: err.message,
    }, 409);
  }
  if (err instanceof TaskNotFoundError) {
    return c.json({ error: 'not_found', details: err.message }, 404);
  }
  throw err;
}

/**
 * The instructions a task's run is sent. Each run is a new child session that remembers nothing,
 * so a task sent back from review carries the result that was sent back and the operator's notes:
 * the agent then changes that work as asked instead of starting over.
 */
function buildKanbanTaskPrompt(task: KanbanTask): string {
  const parts = [
    'You are working on a Kanban task.',
    `Title: ${task.title}`,
    `Description: ${task.description || task.title}`,
  ];
  const feedback = task.feedback ?? [];
  const sentBack = [...feedback].reverse().find((entry) => entry.result?.trim())?.result;
  if (sentBack) {
    parts.push(`An earlier run of this task was sent back. Its result was:\n\n${sentBack}`);
  }
  const notes = operatorNotesFor(task);
  if (notes.length > 0) {
    parts.push(`Notes from the operator on earlier runs, oldest first:\n${notes.map((note) => `- ${note}`).join('\n')}`);
  }
  parts.push('Deliver your result as a clear summary of what was done.');
  return parts.join('\n\n');
}

/** A run is a session the gateway creates under the parent it lists, and sends the task to; without those methods there is none. */
async function missingForRun(): Promise<string | null> {
  for (const method of ['sessions.list', 'sessions.create', 'sessions.send']) {
    if (await gatewayLacks(method)) return method;
  }
  return null;
}

class DuplicateExecutionError extends Error {
  constructor() {
    super('Task is already being executed');
    this.name = 'DuplicateExecutionError';
  }
}

async function gatewayReadyForLaunchRetry(): Promise<boolean> {
  const res = await fetch(new URL('/readyz', config.gatewayUrl), { signal: AbortSignal.timeout(3_000), redirect: 'error' });
  return res.ok && (await res.json() as { ready?: boolean })?.ready === true && !await missingForRun();
}

export function makeKanbanLaunchRetryTick(since: number, ready = gatewayReadyForLaunchRetry, signal?: AbortSignal) {
  const store = getKanbanStore();
  let busy = false;
  let cursor: string | undefined;
  return async () => {
    if (busy || signal?.aborted) return;
    busy = true;
    try {
      const queue = await store.launchRetryQueue(since);
      if (!queue.length || !await ready() || signal?.aborted) return;
      const next = queue[(queue.findIndex(t => t.creationId === cursor) + 1) % queue.length];
      cursor = next.creationId;
      await startTaskRun(store, next.id, { version: next.version, creationId: next.creationId }, { since, signal });
    } catch (err) {
      if (!signal?.aborted && !(err instanceof VersionConflictError || err instanceof DuplicateExecutionError
        || err instanceof InvalidTransitionError || err instanceof TaskNotFoundError)) {
        console.warn('[kanban] Launch retry deferred:', err instanceof Error ? err.message : err);
      }
    } finally {
      busy = false;
    }
  };
}

/** Opt-in, retry-only dispatcher. A persisted claim is not resumed as a retry after restart. */
export function startKanbanLaunchRetries(): void {
  const since = Number(process.env.NERVE_KANBAN_AUTO_SINCE);
  if (stopLaunchRetries || !Number.isSafeInteger(since) || since <= 0) return;
  const abort = new AbortController();
  const tick = makeKanbanLaunchRetryTick(since, gatewayReadyForLaunchRetry, abort.signal);
  const timer = setInterval(() => void trackBackgroundTask(tick()), 15_000).unref();
  stopLaunchRetries = () => {
    clearInterval(timer);
    abort.abort();
    stopLaunchRetries = undefined;
  };
}

/** Starts the agent of a task that waits in Backlog or To do. The launch itself goes on in the background. */
async function startTaskRun(
  store: ReturnType<typeof getKanbanStore>, id: string, seen: z.infer<typeof executeSchema>,
  retry?: { since: number; signal?: AbortSignal },
): Promise<KanbanTask> {
  const { task: started, fallbackLaunch } = await withMutex<StartedTask>(`kanban-execute:${id}`, async () => {
    const existing = await store.getTask(id);
    if (existing.status === 'in-progress') {
      throw new DuplicateExecutionError();
    }
    if (existing.run?.resultUnavailable) {
      throw new KanbanExecutionPreflightError('The agent finished. Refresh Nerve and use Retry result on the task. Older clients can recover with POST /api/kanban/tasks/:id/retry-result.');
    }

    if ((seen.version !== undefined && seen.version !== existing.version)
      || (seen.creationId !== undefined && seen.creationId !== (existing.creationId ?? null))) {
      throw new VersionConflictError(existing.version, existing);
    }
    const parentSessionKey = await launchRoot(existing.assignee);
    const recentSessionsResponse = await gatewayRpcCall('sessions.list', {
      activeMinutes: PARENT_ROOT_LOOKUP_ACTIVE_MINUTES,
      limit: PARENT_ROOT_LOOKUP_SESSIONS_LIMIT,
    }) as { sessions?: GatewaySessionSummary[] };
    const recentSessions = Array.isArray(recentSessionsResponse.sessions) ? recentSessionsResponse.sessions : [];

    let parentSessionExists = recentSessions.some((session) => getSessionKey(session) === parentSessionKey);
    if (!parentSessionExists) {
      const fullSessionsResponse = await gatewayRpcCall('sessions.list', {
        limit: PARENT_ROOT_LOOKUP_SESSIONS_LIMIT,
      }) as { sessions?: GatewaySessionSummary[] };
      const fullSessions = Array.isArray(fullSessionsResponse.sessions) ? fullSessionsResponse.sessions : [];
      parentSessionExists = fullSessions.some((session) => getSessionKey(session) === parentSessionKey);
    }

    if (!parentSessionExists) {
      throw new KanbanExecutionPreflightError(`Parent agent session not found: ${parentSessionKey}`);
    }

    const config = await store.getConfig();
    const { model, thinking } = resolveKanbanLaunchOptions({
      requestedModel: seen.model,
      taskModel: existing.model,
      defaultModel: config.defaultModel,
      requestedThinking: seen.thinking,
      taskThinking: existing.thinking,
      defaultThinking: config.defaultThinking,
    });
    const persistedModel = seen.model ?? existing.model;
    const persistedThinking = seen.thinking ?? existing.thinking;
    const titleSlug = existing.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
    const label = `kb-${titleSlug}-${existing.id}-v${existing.version + 1}-${Date.now()}`;
    const sessionKey = buildKanbanFallbackRunKey(label);
    const task = await store.executeTask(
      id,
      {
        sessionKey,
        parentSessionKey,
        // Even legacy API callers must not launch under a root chosen before a concurrent edit.
        version: existing.version,
        creationId: existing.creationId ?? null,
        model: persistedModel,
        thinking: persistedThinking,
        launchRetry: retry ?? 'track-first-attempt',
      },
      retry ? LAUNCH_RETRY_ACTOR : 'operator',
    );
    // From the task the run starts on, so a note that landed while this request waited is in it
    const prompt = buildKanbanTaskPrompt(task);

    return { task, fallbackLaunch: { sessionKey, parentSessionKey, label, prompt, model, thinking } };
  });

  void trackBackgroundTask((async () => {
    let launchResult: {
      sessionKey: string;
      parentSessionKey: string;
      childSessionKey?: string;
      knownSessionKeysBefore: string[];
      runId?: string;
      launchUnconfirmed?: boolean;
    };
    try {
      launchResult = await launchKanbanFallbackSubagentViaRpc({
        label: fallbackLaunch.label,
        task: fallbackLaunch.prompt,
        parentSessionKey: fallbackLaunch.parentSessionKey,
        model: fallbackLaunch.model,
        thinking: fallbackLaunch.thinking,
        beforeSend: async (childSessionKey, runId) => {
          retry?.signal?.throwIfAborted();
          // Stop and restart must know the exact target even if the send acknowledgement is lost.
          const current = await store.attachRunIdentifiers(id, fallbackLaunch.sessionKey, {
            childSessionKey, runId, launchUnconfirmed: true,
          });
          retry?.signal?.throwIfAborted();
          if (!current || current.status !== 'in-progress' || current.creationId !== started.creationId
            || (retry && current.version !== started.version)) {
            throw new Error('The task changed before its launch could send the task message.');
          }
        },
      });

      if (launchResult.sessionKey !== fallbackLaunch.sessionKey) {
        throw new Error(
          `Run correlation key mismatch, expected ${fallbackLaunch.sessionKey}, got ${launchResult.sessionKey}`,
        );
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(`[kanban] Failed to launch assignee subagent for task ${id}:`, err);
      await finishPolledRun(store, id, {
        sessionKey: fallbackLaunch.sessionKey,
        error: `Spawn failed: ${errorMessage}`,
        preSendCreateFailure: err instanceof KanbanPreSendCreateError,
      }, 5_000);
      return;
    }

    let runEnded = false;
    try {
      if (launchResult.runId || launchResult.childSessionKey) {
        // null: the run is no longer the task's running run
        const attached = await store.attachRunIdentifiers(id, fallbackLaunch.sessionKey, {
          childSessionKey: launchResult.childSessionKey,
          runId: launchResult.runId,
          launchUnconfirmed: launchResult.launchUnconfirmed === true,
        });
        runEnded = attached === null;
      }
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        runEnded = true;
      } else {
        console.error(`[kanban] Failed to attach run metadata for task ${id}:`, err);
      }
    }

    if (runEnded) {
      // The run was aborted, or its card moved out of In Progress, while the launch was in
      // flight. The stored run had no child session key then, so that stop sent nothing, and the
      // child the launch started is still working: ask the gateway to stop it, and watch nothing.
      console.warn(`[kanban] Run for task ${id} ended before its agent session was linked; stopping ${launchResult.childSessionKey ?? 'no known session'}`);
      requestChildStop(launchResult.childSessionKey, id, fallbackLaunch.sessionKey, launchResult.runId);
      return;
    }

    pollFallbackSessionCompletion(store, id, {
      correlationKey: fallbackLaunch.sessionKey,
      parentSessionKey: fallbackLaunch.parentSessionKey,
      childSessionKey: launchResult.childSessionKey,
      expectedChildLabel: fallbackLaunch.label,
      knownSessionKeysBefore: launchResult.knownSessionKeysBefore,
      runId: launchResult.runId,
      launchUnconfirmed: launchResult.launchUnconfirmed,
    });
  })());

  return started;
}

// POST /api/kanban/tasks/:id/execute
app.post('/api/kanban/tasks/:id/execute', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = executeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  const missing = await missingForRun();
  if (missing) return gatewayUnsupportedAction(c, missing);

  try {
    return c.json(await startTaskRun(store, id, parsed.data));
  } catch (err) {
    if (err instanceof DuplicateExecutionError) {
      return c.json({ error: 'duplicate_execution', details: err.message }, 409);
    }
    if (err instanceof KanbanExecutionPreflightError) {
      return c.json({ error: 'invalid_execution_target', details: err.message }, 409);
    }
    if (err instanceof VersionConflictError) {
      return c.json({ error: 'version_conflict', details: 'This task changed. Review it before running.', latest: err.latest }, 409);
    }
    return handleWorkflowError(c, err);
  }
});

// A result retry reads the original child only. No session creation or task launch.
app.post('/api/kanban/tasks/:id/retry-result', rateLimitGeneral, async (c) => {
  const parsed = z.object({ version: z.number().int().positive(), sessionKey: z.string().min(1) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'validation_error', details: 'Expected task version and run key.' }, 400);
  const store = getKanbanStore();
  try {
    const task = await store.getTask(c.req.param('id'));
    const run = task.run;
    if (task.version !== parsed.data.version || !['todo', 'backlog'].includes(task.status) || !run?.resultUnavailable
      || run.status !== 'error' || run.sessionKey !== parsed.data.sessionKey) {
      return c.json({ error: 'version_conflict', details: 'The task or run has changed. Refresh and try again.' }, 409);
    }
    const end = {
      sessionKey: run.sessionKey,
      childSessionKey: run.childSessionKey ?? run.sessionId,
      parentSessionKey: storedRoot(task) ?? undefined,
    };
    const text = await readResult(end, run).catch(() => null);
    if (text === null) return c.json({ error: 'result_unavailable', details: 'Result unavailable. Try again later.' }, 503);
    return c.json(await saveRunEnd(store, task, end, text, parsed.data.version));
  } catch (err) {
    return handleWorkflowError(c, err);
  }
});

// POST /api/kanban/tasks/:id/approve
app.post('/api/kanban/tasks/:id/approve', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = approveSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const task = await store.approveTask(id, parsed.data.note, 'operator', parsed.data.version);
    return c.json(task);
  } catch (err) {
    if (err instanceof VersionConflictError) {
      return c.json({
        error: 'version_conflict',
        details: 'The task changed since you reviewed it. Review it again before approving.',
        serverVersion: err.serverVersion,
        latest: err.latest,
      }, 409);
    }
    return handleWorkflowError(c, err);
  }
});

/**
 * The second half of Send back. The note is with the task whatever happens here, and the window that asked
 * may be closed by now, so a start that is refused is kept on the card as a failed run.
 */
async function startSentBackTask(store: ReturnType<typeof getKanbanStore>, task: KanbanTask): Promise<KanbanTask & { startError?: { error: string; details: string } }> {
  let refused: { error: string; details: string };
  try {
    const missing = await missingForRun();
    if (!missing) return await startTaskRun(store, task.id, { version: task.version, creationId: task.creationId ?? null });
    refused = { error: 'unsupported', details: 'This gateway cannot start agents from here.' };
  } catch (err) {
    // Somebody else took the card meanwhile: it is theirs, and as they left it
    if (err instanceof VersionConflictError || err instanceof DuplicateExecutionError) {
      return { ...await store.getTask(task.id), startError: { error: 'version_conflict', details: 'Somebody else changed the task meanwhile.' } };
    }
    if (err instanceof TaskNotFoundError) throw err;
    refused = { error: 'invalid_execution_target', details: err instanceof Error ? err.message : String(err) };
  }
  const kept = await store.markStartFailed(task.id, task.version, refused.details).catch((err: unknown) => {
    console.error(`[kanban] Failed to keep why task ${task.id} did not start:`, err);
    return task;
  });
  return { ...kept, startError: refused };
}

// POST /api/kanban/tasks/:id/reject
app.post('/api/kanban/tasks/:id/reject', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = rejectSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const task = await store.rejectTask(id, parsed.data.note, 'operator', parsed.data.version);
    if (!parsed.data.start || !task.assignee?.startsWith('agent:')) return c.json(task);
    return c.json(await startSentBackTask(store, task));
  } catch (err) {
    if (err instanceof VersionConflictError) {
      return c.json({
        error: 'version_conflict',
        details: 'The task changed since you reviewed it. Review it again before rejecting.',
        serverVersion: err.serverVersion,
        latest: err.latest,
      }, 409);
    }
    return handleWorkflowError(c, err);
  }
});

// POST /api/kanban/tasks/:id/abort
app.post('/api/kanban/tasks/:id/abort', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = abortSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const task = await store.abortTask(id, parsed.data.note, 'operator', parsed.data.expectedRunKey);
    stopAgentOfRun(task);
    return c.json(task);
  } catch (err) {
    return handleWorkflowError(c, err);
  }
});

// ── Completion webhook ───────────────────────────────────────────────

const completeSchema = z.object({
  sessionKey: z.string().min(1).max(500),
  result: z.string().max(50_000).optional(),
  error: z.string().max(5000).optional(),
});

// POST /api/kanban/tasks/:id/complete
app.post('/api/kanban/tasks/:id/complete', rateLimitGeneral, async (c) => {
  const store = getKanbanStore();
  const id = c.req.param('id');

  let body: unknown = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return c.json({ error: 'validation_error', details: 'Invalid JSON body' }, 400);
  }

  const parsed = completeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      error: 'validation_error',
      details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }, 400);
  }

  try {
    const { error } = parsed.data;
    const current = await store.getTask(id);
    // An agent may name its run by its own session key or run id: the store checks a linked run by the run's key.
    const sessionKey = current.run?.childSessionKey && matchesRunIdentifier(current.run, parsed.data.sessionKey)
      ? current.run.sessionKey
      : parsed.data.sessionKey;
    const task = await saveRunEnd(
      store,
      current,
      {
        sessionKey,
        error,
        parentSessionKey: storedRoot(current) ?? undefined,
        childSessionKey: current.run?.childSessionKey,
      },
      parsed.data.result,
    );
    return c.json(task);
  } catch (err) {
    return handleWorkflowError(c, err);
  }
});

export default app;
