/**
 * The run a room's history read reports going, in the shapes the run on screen uses.
 *
 * OpenClaw answers `chat.history` with `sessionInfo.hasActiveRun` and, on
 * 2026.9+, an `inFlightRun` snapshot: the run's id, the reply text streamed so
 * far, when it started and its progress events (tool starts and results). A
 * room opened mid-run has no other word of what happened before it opened.
 */
import type { ActivityLogEntry, ProcessingStage } from '@/contexts/ChatContext';
import type { AgentToolStreamData, ChatHistoryResponse, RunRetry } from '@/types';
import { readRetryStatus } from '@/lib/runRetry';
import { ACTIVITY_KEPT, appendActivityEntry, buildActivityLogEntry, describeToolResult, trimActivity } from './streamEventHandler';

export interface InFlightRun {
  runId: string;
  /** Reply text streamed so far; empty before any */
  text: string;
  /** When the run started, by the gateway's clock */
  startedAt: number | null;
  /** Every tool call the snapshot holds the start of, for `mergeActivity` to trim */
  activity: ActivityLogEntry[];
  /** When calls ended, by id, also those whose start the snapshot no longer holds */
  ended: ReadonlyMap<string, number>;
  /** A tool call is still out */
  toolRunning: boolean;
  /** The run waits to ask a failing model again */
  retry: RunRetry | null;
}

/**
 * How often a run on screen that no frame has reached lately is read again: an
 * isolated cron run streams to no one, and frames can be lost.
 */
export const QUIET_RUN_POLL_MS = 10_000;
/**
 * Rows such a read asks for. It reports only the run (its rows are not applied),
 * and the gateway sends the snapshot with what room the rows leave; a tool heavy
 * room runs to about 5 KB a row. The run's final or recovery read brings the
 * rows once it is over.
 */
export const QUIET_RUN_READ_ROWS = 10;

/** What a history read says of a run on its session. */
export interface RunReport {
  /** Whether a run was going when the gateway read the transcript; null when it does not say */
  active: boolean | null;
  run: InFlightRun | null;
}

export function readRunReport(res: ChatHistoryResponse | null | undefined): RunReport {
  const run = parseInFlightRun(res?.inFlightRun);
  const exact = res?.sessionInfo?.activeRunIds;
  if (Array.isArray(exact)) {
    return { active: exact.length > 0, run: run && exact.includes(run.runId) ? run : null };
  }
  const reported = res?.sessionInfo?.hasActiveRun;
  return { active: run ? true : typeof reported === 'boolean' ? reported : null, run };
}

function parseInFlightRun(value: unknown): InFlightRun | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as Record<string, unknown>;
  if (typeof snapshot.runId !== 'string' || !snapshot.runId) return null;
  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  const calls = activityFromRunEvents(events, Infinity);
  return {
    runId: snapshot.runId,
    text: typeof snapshot.text === 'string' ? snapshot.text : '',
    startedAt: typeof snapshot.startedAt === 'number' && Number.isFinite(snapshot.startedAt) ? snapshot.startedAt : null,
    activity: calls,
    ended: endedCalls(events),
    toolRunning: calls.some((entry) => entry.phase === 'running'),
    retry: readRetryStatus(events.filter((event) => (event as { stream?: unknown } | null)?.stream === 'run_status').at(-1)?.data),
  };
}

/** The tool events among a run's progress events, with their time. */
function* toolEvents(events: unknown[]): Generator<{ at: number; data: AgentToolStreamData }> {
  for (const value of events) {
    if (!value || typeof value !== 'object') continue;
    const { stream, ts, data } = value as { stream?: unknown; ts?: unknown; data?: AgentToolStreamData };
    if (stream === 'tool' && data) yield { at: typeof ts === 'number' ? ts : Date.now(), data };
  }
}

/**
 * When the calls in a run's progress events ended. The gateway drops the oldest events of a long
 * run, so a result can outlive its start.
 */
function endedCalls(events: unknown[]): Map<string, number> {
  const ended = new Map<string, number>();
  for (const { at, data } of toolEvents(events)) {
    if (!data.toolCallId) continue;
    if (data.phase === 'result') ended.set(data.toolCallId, at);
    else if (data.phase === 'start') ended.delete(data.toolCallId);
  }
  return ended;
}

/** The tool calls in a run's progress events, as the activity log shows them, timed by the events. */
export function activityFromRunEvents(events: unknown[], maxEntries = ACTIVITY_KEPT): ActivityLogEntry[] {
  let log: ActivityLogEntry[] = [];
  for (const { at, data } of toolEvents(events)) {
    if (data.phase === 'start') {
      const entry = buildActivityLogEntry({ stream: 'tool', data });
      if (entry) log = appendActivityEntry(log.filter((e) => e.id !== entry.id), { ...entry, startedAt: at }, maxEntries);
      continue;
    }
    const id = data.toolCallId;
    if (data.phase !== 'result' || !id) continue;
    const words = describeToolResult(data);
    log = log.map((e) => (e.id === id
      ? { ...e, ...words, phase: 'completed' as const, completedAt: at }
      : e));
  }
  return log;
}

/**
 * The run's activity from a snapshot united with what is on screen already.
 * An entry on screen wins over the snapshot's, except that a call either side
 * saw finish shows as completed: a result that came live after the snapshot
 * was taken, or one the snapshot holds that no live frame brought. A call that
 * was in doubt after lost frames is confirmed by a snapshot that lists it.
 */
export function mergeActivity(
  live: ActivityLogEntry[],
  restored: ActivityLogEntry[],
  completedLive: ReadonlyMap<string, number> = new Map(),
  maxEntries = ACTIVITY_KEPT,
): ActivityLogEntry[] {
  const byId = new Map<string, ActivityLogEntry>();
  for (const entry of restored) byId.set(entry.id, entry);
  for (const entry of live) {
    const snapshotEntry = byId.get(entry.id);
    const { unconfirmed, ...call } = entry;
    byId.set(entry.id, entry.phase === 'running' && snapshotEntry?.phase === 'completed'
      ? { ...call, phase: 'completed', completedAt: snapshotEntry.completedAt }
      : unconfirmed && !snapshotEntry ? entry : call);
  }
  const merged = [...byId.values()]
    .map((entry) => {
      const doneAt = completedLive.get(entry.id);
      return entry.phase === 'running' && doneAt !== undefined
        ? { ...entry, phase: 'completed' as const, completedAt: doneAt }
        : entry;
    })
    // The gateway forgets the oldest calls first, so one still in doubt is older than all it lists,
    // whatever this device's clock says.
    .sort((a, b) => Number(Boolean(b.unconfirmed)) - Number(Boolean(a.unconfirmed)) || a.startedAt - b.startedAt);
  return trimActivity(merged, maxEntries);
}

/** The stage a restored run is in: a tool call still out, reply text coming, or neither yet. */
export function stageOfRun(run: InFlightRun): ProcessingStage {
  if (run.toolRunning) return 'tool_use';
  if (run.retry) return 'thinking';
  return run.text ? 'streaming' : 'thinking';
}
