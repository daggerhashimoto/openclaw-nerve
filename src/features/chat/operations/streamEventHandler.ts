/**
 * streamEventHandler: Pure functions for classifying and processing streaming events.
 *
 * Extracted from ChatContext's subscribe callback. No React hooks, setState, or refs.
 */
import type {
  GatewayEvent,
  ChatEventPayload,
  AgentEventPayload,
  AgentToolStreamData,
  ChatMessage,
  ContentBlock,
} from '@/types';
import type { ActivityLogEntry, ProcessingStage } from '@/contexts/ChatContext';
import { extractText, describeToolUse } from '@/utils/helpers';
import { receivedAgentMessage } from '@/features/chat/agentMessages';
import { explainToolUse } from '@/utils/explainToolUse';
import { extractTTSMarkers } from '@/features/tts/useTTS';
import { extractChartMarkers } from '@/features/charts/extractCharts';
import type { ChartData } from '@/features/charts/extractCharts';
import { readRunRetry } from '@/lib/runRetry';

// ─── Agent states that indicate active processing ──────────────────────────────
const ACTIVE_STATES = new Set([
  'thinking', 'processing', 'tool_use', 'executing', 'tool', 'started', 'delta',
]);

const TOOL_ITEM_END_PHASES = new Set(['end', 'complete', 'completed']);

/** Check if an agent state indicates active processing (for mid-stream join detection). */
export function isActiveAgentState(state: string): boolean {
  return ACTIVE_STATES.has(state);
}

// ─── Stream event classification ───────────────────────────────────────────────

export type StreamEventType =
  | 'lifecycle_start'
  | 'lifecycle_end'
  | 'assistant_stream'
  | 'agent_tool_start'
  | 'agent_tool_result'
  | 'tool_item_end'
  | 'agent_state'
  | 'run_retry'
  | 'chat_started'
  | 'chat_status'
  | 'chat_delta'
  | 'chat_final'
  | 'chat_error'
  | 'chat_aborted'
  | 'ignore';

export interface ClassifiedEvent {
  type: StreamEventType;
  /** Original gateway event type ('agent' | 'chat') */
  source: 'agent' | 'chat';
  /** Session key from the payload */
  sessionKey?: string;
  /** Chat/agent run id (if present) */
  runId?: string;
  /** Chat payload sequence (if present) */
  chatSeq?: number;
  /** Gateway frame sequence (if present) */
  frameSeq?: number;
  /** Agent payload (when source === 'agent') */
  agentPayload?: AgentEventPayload;
  /** Chat payload (when source === 'chat') */
  chatPayload?: ChatEventPayload;
}

/**
 * The gateway sends a run's tool frames as `agent` to the connection that started the run, and the
 * same payload as `session.tool` to the others watching its sessions: a second tab, or every tab
 * when a finished background task or another agent's message started it. Read those as agent frames.
 */
export function asAgentFrame(event: GatewayEvent): GatewayEvent {
  return event.event === 'session.tool' ? { ...event, event: 'agent' } : event;
}

/**
 * Classify a raw gateway event into a typed stream event.
 * Returns `null` if the event is not chat/agent related.
 */
export function classifyStreamEvent(event: GatewayEvent): ClassifiedEvent | null {
  const evt = event.event;

  if (evt === 'agent') {
    const ap = (event.payload || {}) as AgentEventPayload;
    const runId = typeof (ap as { runId?: unknown }).runId === 'string'
      ? (ap as { runId: string }).runId
      : undefined;
    const chatSeq = typeof (ap as { seq?: unknown }).seq === 'number'
      ? (ap as { seq: number }).seq
      : undefined;

    const base = {
      source: 'agent' as const,
      sessionKey: ap.sessionKey,
      runId,
      chatSeq,
      frameSeq: event.seq,
      agentPayload: ap,
    };

    // Lifecycle events from CLI agents (Codex, Claude Code CLI)
    if (ap.stream === 'lifecycle') {
      const phase = (ap.data as Record<string, unknown> | undefined)?.phase;
      if (phase === 'start') return { ...base, type: 'lifecycle_start' };
      if (phase === 'end' || phase === 'error') return { ...base, type: 'lifecycle_end' };
      return { ...base, type: 'ignore' };
    }

    // Assistant stream events from CLI agents
    if (ap.stream === 'assistant') {
      return { ...base, type: 'assistant_stream' };
    }

    // Real-time tool event streaming
    if (ap.stream === 'tool') {
      const data = ap.data;
      if (!data) return { ...base, type: 'ignore' };
      if (data.phase === 'start' && data.name && data.toolCallId) {
        return { ...base, type: 'agent_tool_start' };
      }
      if (data.phase === 'result' && data.toolCallId) {
        return { ...base, type: 'agent_tool_result' };
      }
      return { ...base, type: 'ignore' };
    }

    // Item stream: a finished tool item (including the message tool that
    // delivers interim replies) means new transcript entries may be committed.
    if (ap.stream === 'item') {
      const data = (ap.data || {}) as { kind?: unknown; phase?: unknown };
      if (data.kind === 'tool' && typeof data.phase === 'string' && TOOL_ITEM_END_PHASES.has(data.phase)) {
        return { ...base, type: 'tool_item_end' };
      }
      return { ...base, type: 'ignore' };
    }

    // The model provider failed and the gateway waits before it asks again
    if (readRunRetry(event)) return { ...base, type: 'run_retry' };

    // Agent state changes (thinking, tool_use, etc.)
    const agentState = ap.state || ap.agentState;
    if (agentState) {
      return { ...base, type: 'agent_state' };
    }

    return { ...base, type: 'ignore' };
  }

  if (evt === 'chat') {
    const cp = (event.payload || {}) as ChatEventPayload;
    const base = {
      source: 'chat' as const,
      sessionKey: cp.sessionKey,
      runId: cp.runId,
      chatSeq: cp.seq,
      frameSeq: event.seq,
      chatPayload: cp,
    };
    const state = cp.state;

    if (state === 'started') return { ...base, type: 'chat_started' };
    // Protocol v4 gateways send repeated `status` frames instead of `started`.
    if (state === 'status') return { ...base, type: 'chat_status' };
    if (state === 'delta') return { ...base, type: 'chat_delta' };
    if (state === 'final') return { ...base, type: 'chat_final' };
    if (state === 'aborted') return { ...base, type: 'chat_aborted' };
    if (state === 'error') return { ...base, type: 'chat_error' };

    return { ...base, type: 'ignore' };
  }

  return null;
}

// ─── Committed transcript rows ─────────────────────────────────────────────────

export interface CommittedRow {
  sessionKey?: string;
  /** Role of the committed row, when the gateway sent the row itself */
  role?: string;
  /** Another agent's message, which a run answers as it does the operator's prompt. */
  fromAgent?: true;
}

/**
 * Recognize a gateway notice that a row was committed to a session transcript:
 * `session.message` carries the row, and `sessions.changed` with phase
 * `message` reports one the gateway could not project. Returns null for
 * anything else.
 */
export function classifyCommittedRow(event: GatewayEvent): CommittedRow | null {
  const payload = (event.payload || {}) as { sessionKey?: unknown; phase?: unknown; message?: unknown };
  const sessionKey = typeof payload.sessionKey === 'string' ? payload.sessionKey : undefined;

  if (event.event === 'session.message') {
    const message = payload.message as ChatMessage | undefined;
    const role = typeof message?.role === 'string' ? message.role : undefined;
    return { sessionKey, role, ...(message && receivedAgentMessage(message) && { fromAgent: true }) };
  }
  if (event.event === 'sessions.changed' && payload.phase === 'message') {
    return { sessionKey };
  }
  return null;
}

// ─── Delta extraction ──────────────────────────────────────────────────────────

/**
 * Resolve the full streaming text after a chat delta event.
 *
 * A `message` snapshot is authoritative. Protocol v4 gateways only include one
 * on the first frame of a run or a new baseline; later frames carry the append
 * in `deltaText`, or the whole replacement when `replace` is set. Markers are
 * stripped from the accumulated text so ones split across frames still match.
 * Returns null if the event carries no text update.
 */
export function extractStreamDelta(
  chatPayload: ChatEventPayload,
  previousText = '',
): { text: string; cleaned: string; ttsText: string | null; charts: ChartData[] } | null {
  if (chatPayload.state !== 'delta') return null;

  let text: string;
  if (chatPayload.message && typeof chatPayload.message !== 'string') {
    text = extractText(chatPayload.message);
  } else if (typeof chatPayload.deltaText === 'string') {
    text = chatPayload.replace ? chatPayload.deltaText : previousText + chatPayload.deltaText;
  } else {
    return null;
  }

  return { text, ...cleanStreamText(text) };
}

/**
 * A run's text so far from its snapshot and the live text received since the
 * room opened, or null when the two do not line up.
 *
 * The gateway's snapshot and its chat frames come from the same buffer, and the
 * snapshot was read after the first live append (the first `shared` characters
 * of `live`) went out, so the live text starts at a place in the snapshot from
 * where the two agree for at least that long. The snapshot can end before the
 * live text does (appends sent while the read was out) or after it (text not
 * sent yet, which the next append brings), by a few words either way. Of the
 * places that agree, the one where the two would end closest together is
 * taken, so the same words earlier in the reply are not mistaken for it.
 */
export function joinStreamText(snapshot: string, live: string, shared: number): string | null {
  let best: number | null = null;
  let bestGap = Infinity;
  for (let at = snapshot.length - shared; at >= 0; at -= 1) {
    const rest = snapshot.length - at;
    const gap = Math.abs(rest - live.length);
    // Further back, the two would only end further apart.
    if (rest > live.length && gap >= bestGap) break;
    if (gap < bestGap && snapshot.startsWith(rest < live.length ? live.slice(0, rest) : live, at)) {
      best = at;
      bestGap = gap;
    }
  }
  return best === null ? null : snapshot.slice(0, best) + live;
}

/** Streamed reply text as shown: TTS and chart markers taken out. */
export function cleanStreamText(text: string): { cleaned: string; ttsText: string | null; charts: ChartData[] } {
  const { cleaned: ttsStripped, ttsText } = extractTTSMarkers(text);
  const { cleaned, charts } = extractChartMarkers(ttsStripped);
  return { cleaned, ttsText, charts };
}

// ─── Final message extraction ──────────────────────────────────────────────────

export interface FinalMessageData {
  message: ChatMessage;
  text: string;
  ttsText: string | null;
  charts: ChartData[];
}

function createSyntheticAssistantMessage(content: string | ContentBlock[]): ChatMessage {
  return {
    role: 'assistant',
    content,
    timestamp: Date.now(),
  };
}

/**
 * Extract all final messages from a chat 'final' event.
 * Supports payload.messages[], payload.message, and payload.content.
 */
export function extractFinalMessages(chatPayload: ChatEventPayload): ChatMessage[] {
  if (Array.isArray(chatPayload.messages) && chatPayload.messages.length > 0) {
    return chatPayload.messages;
  }

  if (chatPayload.message) {
    if (typeof chatPayload.message === 'string') {
      return [createSyntheticAssistantMessage(chatPayload.message)];
    }
    return [chatPayload.message];
  }

  if (Array.isArray(chatPayload.content) && chatPayload.content.length > 0) {
    return [createSyntheticAssistantMessage(chatPayload.content)];
  }

  return [];
}

/**
 * Extract a representative final assistant message and TTS text from a chat 'final' event.
 * Returns null if no renderable message is present.
 */
export function extractFinalMessage(chatPayload: ChatEventPayload): FinalMessageData | null {
  const messages = extractFinalMessages(chatPayload);
  if (messages.length === 0) return null;

  const representative = [...messages].reverse().find(m => m.role === 'assistant') || messages[messages.length - 1];
  const text = extractText(representative) || '';
  const { ttsText } = extractTTSMarkers(text);
  const { charts } = extractChartMarkers(text);
  return { message: representative, text, ttsText, charts };
}

// ─── Activity log helpers ──────────────────────────────────────────────────────

type ToolWords = Partial<Pick<ActivityLogEntry, 'description' | 'explanation' | 'failed'>>;

/**
 * Build an ActivityLogEntry from an agent tool-start event.
 * Returns null if the event data is insufficient.
 */
export function buildActivityLogEntry(agentPayload: AgentEventPayload): ActivityLogEntry | null {
  const data = agentPayload.data;
  if (!data || data.phase !== 'start' || !data.name || !data.toolCallId) return null;

  const desc = describeToolUse(data.name, data.args || {}) || data.name;

  return {
    id: data.toolCallId,
    toolName: data.name,
    description: desc,
    explanation: explainToolUse(data.name, data.args),
    startedAt: Date.now(),
    phase: 'running',
    ...(data.args && { input: data.args }),
    ...(data.parentToolCallId && { parentId: data.parentToolCallId }),
  };
}

/**
 * Better words from a tool result, when the result says what the start
 * could not. Codex reports a web search before it knows the query, so its
 * start reads "searching the web" and only the result names the query.
 */
export function describeToolResult(data: AgentToolStreamData | undefined): ToolWords | null {
  if (!data || data.name !== 'web_search' || !data.result || typeof data.result !== 'object') return null;
  const { query, queries, action, url, pattern } = data.result as Record<string, unknown>;
  if (!query && !queries && !url && !pattern) return null;
  const args = { query, queries, action, url, pattern };
  const description = describeToolUse('web_search', args);
  return description ? { description, explanation: explainToolUse('web_search', args) } : null;
}

/**
 * Mark a tool as completed in the activity log (returns a new array), taking
 * the result's words when it has better ones.
 */
export function markToolCompleted(
  log: ActivityLogEntry[],
  toolCallId: string,
  words?: ToolWords | null,
): ActivityLogEntry[] {
  return log.map(e =>
    e.id === toolCallId
      ? { ...e, ...words, phase: 'completed' as const, completedAt: Date.now() }
      : e,
  );
}

/**
 * After lost frames (a dropped connection, a gap): any call still out may have ended meanwhile. Until
 * a snapshot lists it, it is trimmed like a finished one, so it cannot stay on the line for good.
 */
export function doubtRunning(log: ActivityLogEntry[]): ActivityLogEntry[] {
  return log.some((entry) => entry.phase === 'running' && !entry.unconfirmed)
    ? log.map((entry) => (entry.phase === 'running' ? { ...entry, unconfirmed: true } : entry))
    : log;
}

/** As many calls as the live activity log keeps, unless more than that are still out. */
export const ACTIVITY_KEPT = 6;
/** The most calls kept as still out, in case their results never arrive. */
const RUNNING_KEPT = 24;

/**
 * The latest calls, dropping finished ones first. A call still out stays however old it is: the
 * live line counts those, and goes back to one when a later call ends.
 */
export function trimActivity(log: ActivityLogEntry[], maxEntries = ACTIVITY_KEPT): ActivityLogEntry[] {
  const surplus = log.length - maxEntries;
  if (surplus <= 0) return log;
  const dropped = new Set(log.filter((entry) => entry.phase === 'completed' || entry.unconfirmed).slice(0, surplus));
  return log.filter((entry) => !dropped.has(entry)).slice(-Math.max(maxEntries, RUNNING_KEPT));
}

/**
 * Append a new entry to the activity log, trimmed to maxEntries. A running call reported started
 * again (its arguments arrived late) replaces its entry and keeps its clock.
 */
export function appendActivityEntry(
  log: ActivityLogEntry[],
  entry: ActivityLogEntry,
  maxEntries = ACTIVITY_KEPT,
): ActivityLogEntry[] {
  const before = log.find((e) => e.id === entry.id);
  const others = before ? log.filter((e) => e !== before) : log;
  return trimActivity([...others, before?.phase === 'running' ? { ...entry, startedAt: before.startedAt } : entry], maxEntries);
}

// ─── Processing stage derivation ───────────────────────────────────────────────

/**
 * Derive the processing stage from an agent state string.
 */
export function deriveProcessingStage(agentState: string): ProcessingStage {
  if (agentState === 'thinking' || agentState === 'processing') return 'thinking';
  if (agentState === 'tool_use' || agentState === 'executing' || agentState === 'tool') return 'tool_use';
  return null;
}
