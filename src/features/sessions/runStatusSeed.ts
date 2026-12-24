/**
 * The live status a session's history read reports for its run.
 *
 * A pane's thinking, writing and tool states come from the gateway's live frames, so a page
 * opened or reconnected mid-run has none until the next frame, and a long tool call or a long
 * think shows no motion until it is over. The `inFlightRun` snapshot of a history read says what
 * the run is doing, so the session starts from it.
 */
import type { ChatHistoryResponse, GranularAgentState } from '@/types';
import { activityFromRunEvents, readRunReport } from '@/features/chat/operations/inFlightRun';

export interface SeededRun {
  /** The run's id, when the gateway sent a snapshot */
  runId: string | null;
  status: GranularAgentState;
}

/**
 * The status a history read shows for the session's run, in the shape the live frames give it,
 * or null when the read reports no run going.
 *
 * A call still out is that tool, as a tool start frame shows it. Otherwise the run is thinking,
 * or writing when it has text and no calls: a snapshot's text can come from before its calls,
 * and a run writing now corrects a thinking pane with its next delta, while a thinking one sends
 * nothing to correct a writing pane. A run reported going without a snapshot is thinking.
 */
export function seededRunStatus(res: ChatHistoryResponse | null | undefined, now = Date.now()): SeededRun | null {
  const report = readRunReport(res);
  if (report.active !== true) return null;
  const run = report.run;
  const snapshot = res?.inFlightRun as { events?: unknown } | undefined;
  const calls = run && Array.isArray(snapshot?.events) ? activityFromRunEvents(snapshot.events, Infinity) : [];
  const toolSeq = calls.length > 0 ? { toolSeq: calls.length } : {};
  const at = (time: number | null | undefined) => Math.min(time ?? now, now);

  const out = calls.filter((call) => call.phase === 'running').at(-1);
  if (out) {
    return {
      runId: run?.runId ?? null,
      status: {
        status: 'THINKING',
        toolName: out.toolName,
        toolDescription: out.explanation,
        toolCall: out.description,
        ...toolSeq,
        since: at(out.startedAt),
      },
    };
  }
  const lastCall = calls.reduce<number | null>((last, call) => Math.max(last ?? 0, call.completedAt ?? call.startedAt), null);
  return {
    runId: run?.runId ?? null,
    status: {
      status: run?.text && calls.length === 0 && !run.retry ? 'STREAMING' : 'THINKING',
      ...(run?.retry ? { retry: run.retry } : {}),
      ...toolSeq,
      since: at(lastCall ?? run?.startedAt),
    },
  };
}
