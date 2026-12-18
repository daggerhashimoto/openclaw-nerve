/**
 * The run a room's history read reports going, in the shapes the run on screen uses.
 *
 * OpenClaw answers `chat.history` with `sessionInfo.hasActiveRun` and, on
 * 2026.9+, an `inFlightRun` snapshot: the run's id, the reply text streamed so
 * far, when it started and its progress events (tool starts and results). A
 * room opened mid-run has no other word of what happened before it opened.
 */
import type { ActivityLogEntry, ProcessingStage } from '@/contexts/ChatContext';
import type { AgentToolStreamData, ChatHistoryResponse } from '@/types';
import { appendActivityEntry, buildActivityLogEntry, describeToolResult } from './streamEventHandler';

export interface InFlightRun {
  runId: string;
  /** Reply text streamed so far; empty before any */
  text: string;
  /** When the run started, by the gateway's clock */
  startedAt: number | null;
  /** The run's tool calls so far, the last six as the log shows them */
  activity: ActivityLogEntry[];
  /** A tool call is still out, also one older than the six shown */
  toolRunning: boolean;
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
  const calls = activityFromRunEvents(Array.isArray(snapshot.events) ? snapshot.events : [], Infinity);
  return {
    runId: snapshot.runId,
    text: typeof snapshot.text === 'string' ? snapshot.text : '',
    startedAt: typeof snapshot.startedAt === 'number' && Number.isFinite(snapshot.startedAt) ? snapshot.startedAt : null,
    activity: calls.slice(-ACTIVITY_SHOWN),
    toolRunning: calls.some((entry) => entry.phase === 'running'),
  };
}

/** As many calls as the live activity log keeps. */
const ACTIVITY_SHOWN = 6;

/** The tool calls in a run's progress events, as the activity log shows them, timed by the events. */
export function activityFromRunEvents(events: unknown[], maxEntries = ACTIVITY_SHOWN): ActivityLogEntry[] {
  let log: ActivityLogEntry[] = [];
  for (const value of events) {
    if (!value || typeof value !== 'object') continue;
    const event = value as { stream?: unknown; ts?: unknown; data?: AgentToolStreamData };
    if (event.stream !== 'tool' || !event.data) continue;
    const at = typeof event.ts === 'number' ? event.ts : Date.now();
    if (event.data.phase === 'start') {
      const entry = buildActivityLogEntry({ stream: 'tool', data: event.data });
      if (entry) log = appendActivityEntry(log.filter((e) => e.id !== entry.id), { ...entry, startedAt: at }, maxEntries);
      continue;
    }
    const id = event.data.toolCallId;
    if (event.data.phase !== 'result' || !id) continue;
    const description = describeToolResult(event.data);
    log = log.map((e) => (e.id === id
      ? { ...e, ...(description ? { description } : {}), phase: 'completed' as const, completedAt: at }
      : e));
  }
  return log;
}

/**
 * The run's activity from a snapshot united with what is on screen already.
 * An entry on screen wins over the snapshot's, except that a call either side
 * saw finish shows as completed: a result that came live after the snapshot
 * was taken, or one the snapshot holds that no live frame brought.
 */
export function mergeActivity(
  live: ActivityLogEntry[],
  restored: ActivityLogEntry[],
  completedLive: ReadonlyMap<string, number> = new Map(),
  maxEntries = 6,
): ActivityLogEntry[] {
  const byId = new Map<string, ActivityLogEntry>();
  for (const entry of restored) byId.set(entry.id, entry);
  for (const entry of live) {
    const snapshotEntry = byId.get(entry.id);
    byId.set(entry.id, entry.phase === 'running' && snapshotEntry?.phase === 'completed'
      ? { ...entry, phase: 'completed', completedAt: snapshotEntry.completedAt }
      : entry);
  }
  const merged = [...byId.values()]
    .map((entry) => {
      const doneAt = completedLive.get(entry.id);
      return entry.phase === 'running' && doneAt !== undefined
        ? { ...entry, phase: 'completed' as const, completedAt: doneAt }
        : entry;
    })
    .sort((a, b) => a.startedAt - b.startedAt);
  return merged.length > maxEntries ? merged.slice(-maxEntries) : merged;
}

/** The stage a restored run is in: a tool call still out, reply text coming, or neither yet. */
export function stageOfRun(run: InFlightRun): ProcessingStage {
  if (run.toolRunning) return 'tool_use';
  return run.text ? 'streaming' : 'thinking';
}
