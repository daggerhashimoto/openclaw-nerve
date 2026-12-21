/**
 * Hermes run events → OpenClaw `chat` and `agent` event payloads, one translator per run.
 *
 * In (`GET /v1/runs/{id}/events`, gateway/platforms/api_server_runs.py:179-184 and :1104-1250):
 * `tool.started {tool, preview, tool_call_id}`, `tool.completed {tool, duration, error,
 * tool_call_id, preview}`, `message.delta {delta}`, `message.interim {text, already_streamed}`,
 * `reasoning.available`, `approval.request`, and one terminal `run.completed {output, usage}`,
 * `run.cancelled`, `run.failed {error}` or `run.interrupted`.
 *
 * Out, as Nerve reads them (src/features/chat/operations/streamEventHandler.ts):
 * - `agent` `lifecycle` start, then a `chat` `status` frame that begins the turn;
 * - `agent` `tool` start/result with `toolCallId` (Hermes' `tool_call_id`, or a made-up one when
 *   a tool event lacks it);
 * - `chat` `delta` with v4 `deltaText`. The first text of the run, and the first after a tool
 *   ran, is a new baseline: it carries a `message` snapshot and `replace`, so narration before a
 *   tool call is not glued to the answer after it (history shows both rows);
 * - at the end, `agent` `lifecycle` end (or error) first and then `chat` `final` / `aborted` /
 *   `error`, the order OpenClaw 2026.9 uses (src/test/sim/gatewaySim.ts). The lifecycle end of a run
 *   Nerve has not finalized makes it read history, which is what brings in rows the stream never
 *   showed (an aborted tool call, Hermes' canned reply to a stop).
 *
 * - `replay.truncated` (api_server_runs.py:1346-1354) means Hermes no longer holds every event
 *   since the stream's cursor, so text in between is missing. The next text starts a new
 *   baseline, as after a tool, rather than being glued to text it does not follow; the final
 *   frame then carries the reply Hermes stored.
 *
 * Every payload carries `runId`, `sessionKey` and `agentId`, and one `seq` counter per run shared
 * by both streams (protocol v4). Nerve needs `sessionKey` on agent events (streamEventHandler.ts
 * classifyStreamEvent), though the published AgentEvent schema does not list it.
 */
import type { HermesRunEvent } from '../hermes/types.js';

export interface OutboundEvent {
  event: 'chat' | 'agent';
  payload: Record<string, unknown>;
}

export type TerminalKind = 'completed' | 'cancelled' | 'failed';

export interface TerminalInfo {
  kind: TerminalKind;
  /** Hermes' terminal status (completed, cancelled, interrupted, failed) or "lost". */
  status: string;
  output?: string;
  error?: string;
}

/** The run as `chat.history` reports it while it goes (src/features/chat/operations/inFlightRun.ts). */
export interface InFlightSnapshot {
  runId: string;
  text: string;
  startedAt: number;
  events: Array<{ stream: 'tool'; ts: number; data: Record<string, unknown> }>;
}

export interface TranslatorInit {
  runId: string;
  sessionKey: string;
  agentId: string;
  startedAt?: number;
  /** Scrubs secrets from text Hermes sends back (an error message, say). */
  scrub?: (text: string) => string;
  now?: () => number;
}

const MAX_SNAPSHOT_EVENTS = 50;
const MAX_OPEN_TOOLS = 256;
const MAX_ERROR_CHARS = 2_000;
export const MAX_SEGMENT_CHARS = 500_000;

/** Tool args from Hermes' one-line `preview`, keyed the way Nerve's tool descriptions read them. */
export function toolArgs(tool: string, preview: unknown): Record<string, unknown> {
  if (typeof preview !== 'string' || preview.length === 0) return {};
  const text = preview.length > 500 ? `${preview.slice(0, 500)}…` : preview;
  if (tool === 'terminal' || tool === 'shell' || tool === 'exec' || tool === 'bash') return { command: text };
  if (/file|read|write|patch|edit/i.test(tool)) return { path: text };
  if (/search/i.test(tool)) return { query: text };
  if (/fetch|browse|url|web/i.test(tool)) return { url: text };
  return { summary: text };
}

export class RunTranslator {
  readonly runId: string;
  readonly sessionKey: string;
  readonly agentId: string;
  readonly startedAt: number;
  private seq = 0;
  private segment = '';
  private segmentOpen = false;
  private toolSinceText = false;
  private madeUpIds = 0;
  private readonly openTools = new Map<string, string>();
  private readonly unnamedOpen: Array<{ id: string; name: string }> = [];
  private readonly toolLog: InFlightSnapshot['events'] = [];
  private readonly scrub: (text: string) => string;
  private readonly now: () => number;
  private ended = false;

  constructor(init: TranslatorInit) {
    this.runId = init.runId;
    this.sessionKey = init.sessionKey;
    this.agentId = init.agentId;
    this.now = init.now ?? Date.now;
    this.startedAt = init.startedAt ?? this.now();
    this.scrub = init.scrub ?? ((text) => text);
  }

  /** Text streamed in the current segment. */
  get text(): string {
    return this.segment;
  }

  /** The seq of the last frame made. */
  get frameSeq(): number {
    return this.seq;
  }

  /** Never number a frame at or below `seq` (a run resumed after a restart goes on from there). */
  advanceSeqTo(seq: number): void {
    if (seq > this.seq) this.seq = seq;
  }

  private base(): Record<string, unknown> {
    this.seq += 1;
    return { runId: this.runId, sessionKey: this.sessionKey, agentId: this.agentId, seq: this.seq };
  }

  private agent(stream: string, data: Record<string, unknown>): OutboundEvent {
    return { event: 'agent', payload: { ...this.base(), stream, ts: this.now(), data } };
  }

  private chat(fields: Record<string, unknown>): OutboundEvent {
    return { event: 'chat', payload: { ...this.base(), ...fields } };
  }

  /** The frames that open the run. */
  start(): OutboundEvent[] {
    return [
      this.agent('lifecycle', { phase: 'start', startedAt: this.startedAt }),
      this.chat({ state: 'status', phase: 'waiting_for_model' }),
    ];
  }

  /** Frames for one Hermes event, and the terminal outcome when the event ends the run. */
  translate(event: HermesRunEvent): { frames: OutboundEvent[]; terminal: TerminalInfo | null } {
    if (this.ended) return { frames: [], terminal: null };
    switch (event.event) {
      case 'message.delta':
        return { frames: this.text_(typeof event.delta === 'string' ? event.delta : ''), terminal: null };
      case 'message.interim':
        // Commentary already streamed as deltas is in the buffer; one that was not is a new segment
        if (event.already_streamed === true || typeof event.text !== 'string') return { frames: [], terminal: null };
        this.toolSinceText = true;
        return { frames: this.text_(event.text), terminal: null };
      case 'tool.started':
        return { frames: [this.toolStart(event)], terminal: null };
      case 'tool.completed':
      case 'tool.failed':
        return { frames: [this.toolResult(event)], terminal: null };
      case 'run.completed':
        return { frames: [], terminal: { kind: 'completed', status: 'completed', output: typeof event.output === 'string' ? event.output : undefined } };
      case 'run.cancelled':
      case 'run.interrupted':
        return { frames: [], terminal: { kind: 'cancelled', status: event.event.slice(4), error: this.errorText(event.error) } };
      case 'run.failed':
        return { frames: [], terminal: { kind: 'failed', status: 'failed', error: this.errorText(event.error) ?? 'Hermes run failed' } };
      case 'replay.truncated':
        // Events were lost between the cursor and what Hermes still holds: start text over
        this.toolSinceText = true;
        return { frames: [], terminal: null };
      default:
        // reasoning.available, approval.*, run.steered, subagent.*, run.queued:
        // nothing on Nerve's chat stream (the approvals group listens through RunManager)
        return { frames: [], terminal: null };
    }
  }

  private errorText(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    const text = this.scrub(value);
    return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text;
  }

  private text_(delta: string): OutboundEvent[] {
    if (!delta) return [];
    if (!this.segmentOpen || this.toolSinceText) {
      const replace = this.segmentOpen;
      this.segment = delta.length > MAX_SEGMENT_CHARS ? delta.slice(0, MAX_SEGMENT_CHARS) : delta;
      this.segmentOpen = true;
      this.toolSinceText = false;
      return [this.chat({
        state: 'delta',
        deltaText: delta,
        ...(replace ? { replace: true } : {}),
        message: { role: 'assistant', content: [{ type: 'text', text: delta }], timestamp: this.now() },
      })];
    }
    if (this.segment.length < MAX_SEGMENT_CHARS) {
      const remaining = MAX_SEGMENT_CHARS - this.segment.length;
      this.segment += delta.length > remaining ? delta.slice(0, remaining) : delta;
    }
    return [this.chat({ state: 'delta', deltaText: delta })];
  }

  private toolStart(event: HermesRunEvent): OutboundEvent {
    const name = typeof event.tool === 'string' && event.tool ? event.tool.slice(0, 128) : 'tool';
    let id = typeof event.tool_call_id === 'string' && event.tool_call_id ? event.tool_call_id.slice(0, 256) : '';
    if (!id) {
      id = `${this.runId}:tool-${++this.madeUpIds}`;
      this.unnamedOpen.push({ id, name });
      if (this.unnamedOpen.length > MAX_OPEN_TOOLS) this.unnamedOpen.shift();
    }
    this.openTools.set(id, name);
    if (this.openTools.size > MAX_OPEN_TOOLS) this.openTools.delete(this.openTools.keys().next().value as string);
    this.toolSinceText = true;
    const data = { phase: 'start', name, toolCallId: id, args: toolArgs(name, event.preview) };
    this.logTool(data);
    return this.agent('tool', data);
  }

  private toolResult(event: HermesRunEvent): OutboundEvent {
    let id = typeof event.tool_call_id === 'string' && event.tool_call_id ? event.tool_call_id.slice(0, 256) : '';
    const named = typeof event.tool === 'string' && event.tool ? event.tool.slice(0, 128) : null;
    if (!id) {
      const at = this.unnamedOpen.findIndex((open) => named === null || open.name === named);
      if (at >= 0) id = this.unnamedOpen.splice(at, 1)[0].id;
      else id = `${this.runId}:tool-${++this.madeUpIds}`;
    }
    const name = named ?? this.openTools.get(id) ?? 'tool';
    this.openTools.delete(id);
    const preview = typeof event.preview === 'string' ? event.preview : '';
    const data: Record<string, unknown> = {
      phase: 'result',
      name,
      toolCallId: id,
      isError: event.event === 'tool.failed' || Boolean(event.error),
      ...(preview ? { result: preview.length > 500 ? `${preview.slice(0, 500)}…` : preview } : {}),
    };
    this.logTool(data);
    return this.agent('tool', data);
  }

  private logTool(data: Record<string, unknown>): void {
    this.toolLog.push({ stream: 'tool', ts: this.now(), data });
    if (this.toolLog.length > MAX_SNAPSHOT_EVENTS) this.toolLog.shift();
  }

  /**
   * The frames that end the run. `reply` is the transcript's reply that ended it, when the read
   * after the run found one: its words go in the final (or aborted) frame.
   */
  finish(terminal: TerminalInfo, replyText: string | null): OutboundEvent[] {
    if (this.ended) return [];
    this.ended = true;
    const endedAt = this.now();
    if (terminal.kind === 'completed') {
      const text = replyText ?? terminal.output ?? this.segment;
      return [
        this.agent('lifecycle', { phase: 'end', endedAt }),
        this.chat({
          state: 'final',
          stopReason: 'stop',
          message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: endedAt },
        }),
      ];
    }
    if (terminal.kind === 'cancelled') {
      const text = replyText ?? (this.segment || null);
      return [
        this.agent('lifecycle', { phase: 'end', endedAt, aborted: true }),
        this.chat({
          state: 'aborted',
          stopReason: 'aborted',
          ...(text ? { message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: endedAt } } : {}),
        }),
      ];
    }
    const errorMessage = terminal.error ?? 'Hermes run failed';
    return [
      this.agent('lifecycle', { phase: 'error', endedAt, error: errorMessage }),
      this.chat({ state: 'error', errorMessage }),
    ];
  }

  get finished(): boolean {
    return this.ended;
  }

  snapshot(maxChars?: number): InFlightSnapshot {
    const limit = typeof maxChars === 'number' && maxChars > 0 ? Math.min(maxChars, MAX_SEGMENT_CHARS) : MAX_SEGMENT_CHARS;
    const text = this.segment.length > limit ? `${this.segment.slice(0, limit)}…` : this.segment;
    return { runId: this.runId, text, startedAt: this.startedAt, events: [...this.toolLog] };
  }
}
