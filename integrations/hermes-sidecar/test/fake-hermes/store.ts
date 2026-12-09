/**
 * The fake Hermes' model: sessions (with compression lineage), transcript rows, and runs driven by
 * scripts.
 *
 * Shapes follow Hermes v1.0.0 at 2e0157dd and the HS-R0 capture corpus (test/fixtures, and
 * projects/nerve-strategy/hermes-sidecar/captures):
 * - session rows: gateway/platforms/api_server.py:2438 `_session_response`;
 * - message rows: api_server.py:2473 `_message_response` (messages-default.json); prompts come back
 *   with `display_kind: "internal_notification"`;
 * - run events: api_server_runs.py:179-184 and `_run_event` :263 (runs-events-*.sse):
 *   `{event, run_id, timestamp, ...fields}` with `seq`, tool events carrying `tool_call_id`.
 *
 * Behaviour copied from the real server (the corpus, and the rig's `hsr0-seed-runs` transcript):
 * - a run persists the prompt, a `tool_calls` assistant row and a `tool` row per tool, then the
 *   reply row;
 * - a stop mid-tool ends the tool with `tool.completed {error: true}`, stores the tool row as
 *   `[Command interrupted]` (exit 130) and a hidden `interrupted` assistant row, then
 *   `run.cancelled {turn_exit_reason: "interrupted_by_user"}` (runs-events-abort-mid-tool.sse);
 * - a stop during the model call is a lone `run.cancelled {turn_exit_reason:
 *   "interrupted_during_api_call"}` (runs-events-abort-before-tool.sse), and the transcript holds
 *   Hermes' canned reply as a `failed_turn` row (agent/turn_failure_copy.py:60);
 * - a steer lands as a `user` row with `display_kind: "steer"` inside the run;
 * - the event stream replays from `Last-Event-ID` and ends with `: stream closed`.
 */
import { randomBytes } from 'node:crypto';

export const CANNED_STOP_REPLY = 'Your request was not processed. Send it again if you still want me to carry it out.';

export interface FakeSession {
  id: string;
  title: string | null;
  source: string;
  model: string | null;
  startedAt: number;
  lastActive: number;
  rootId: string;
  rotatedTo: string | null;
  hidden: boolean;
  archived: boolean;
  inputTokens: number;
  outputTokens: number;
  /**
   * More fields for this session's rows in `GET /api/sessions[/{id}]` (cost columns, `pinned`,
   * `parent_session_id`, ...): a card sets them here rather than editing the sessions area.
   */
  extra: Record<string, unknown>;
}

/**
 * A prompt a scripted tool raises before it can finish: `approval.request` or `clarify.request`
 * (HS-R0 captures approvals-*.sse, clarify-*.sse). The run waits until it is answered through
 * `FakeStore.answerControl` (the approvals and clarify areas' routes), stopped, or timed out.
 */
export interface ControlSpec {
  kind: 'approval' | 'clarify';
  /** The event's own fields: `command`, `description`, `choices` (approval) or `question`, `choices`, `multi_select` (clarify). */
  fields?: Record<string, unknown>;
  /** Unanswered after this long: an approval fails closed, a clarify goes on with no answer ("Surprises" 6). */
  timeoutMs?: number;
  /** Whether the tool fails for an answer (null: unanswered). Default: an approval fails unless allowed. */
  failsOn?: (answer: string | null) => boolean;
}

export interface FakeRow {
  id: number;
  session_id: string;
  role: string;
  content: unknown;
  tool_call_id: string | null;
  tool_calls: unknown[] | null;
  tool_name: string | null;
  timestamp: number;
  token_count: null;
  finish_reason: string | null;
  reasoning: string | null;
  reasoning_content: string | null;
  display_kind: string | null;
}

/** One step of a scripted run. */
export type Step =
  | { delay: number }
  | { delta: string }
  | { interim: string; alreadyStreamed?: boolean }
  | { reasoning: string }
  | { tool: string; preview?: string; args?: Record<string, unknown>; result?: string; error?: boolean; ms?: number; noCallId?: boolean; narration?: string; control?: ControlSpec }
  | { hang: true }
  | { complete: string; reasoning?: string }
  | { steer: string }
  | { gate: string }
  | { fail: string }
  | { dropStream: true }
  | { forgetStream: true }
  | { emit: string; fields?: Record<string, unknown> };

export type RunStatus = 'running' | 'waiting_for_approval' | 'stopping' | 'completed' | 'cancelled' | 'failed' | 'interrupted';

/** A control prompt the run waits on, as `pending_controls` lists it. */
export interface PendingControl {
  kind: 'approval' | 'clarify';
  prompt_id: string;
  execution_generation: number;
  [field: string]: unknown;
}

export type StreamItem = { seq: number; payload: Record<string, unknown> } | 'end' | 'drop';

export interface FakeRun {
  id: string;
  sessionId: string;
  input: string;
  status: RunStatus;
  backlog: Array<{ seq: number; payload: Record<string, unknown> }>;
  nextSeq: number;
  subscribers: Set<(item: StreamItem) => void>;
  streamForgotten: boolean;
  output: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  stopRequested: boolean;
  wake: (() => void) | null;
  done: Promise<void>;
  /** The run's execution generation; an answer must name it. */
  generation: number;
  /** Prompts waiting for an answer. */
  pending: PendingControl[];
  /** Answers given, in order ({prompt_id, value}; null for a prompt that timed out). */
  answers: Array<{ kind: string; prompt_id: string; value: string | null }>;
  /** `*.settled` events held back until the run ends (an approval that timed out). */
  lateSettles: PendingControl[];
}

const now = () => Date.now() / 1000;

export function defaultScript(input: string): Step[] {
  return [{ delta: 'Echo: ' }, { delta: input }, { complete: `Echo: ${input}` }];
}

export class FakeStore {
  readonly sessions = new Map<string, FakeSession>();
  readonly rows = new Map<string, FakeRow[]>();
  readonly runs = new Map<string, FakeRun>();
  readonly idempotency = new Map<string, { fingerprint: string; runId: string }>();
  /** Ids of deleted sessions: Hermes fences them, so they cannot be used or created again. */
  readonly fenced = new Set<string>();
  /** Rows an in-place compaction archived, by lineage root: shown only with `include_compacted=true`. */
  readonly compacted = new Map<string, FakeRow[]>();
  /** Scripts for the next runs, taken in order; then `script(input)`. */
  readonly scripts: Step[][] = [];
  script: (input: string) => Step[] = defaultScript;
  maxConcurrentRuns = Number.POSITIVE_INFINITY;
  /** Split each SSE frame into byte chunks written apart (to cut lines and UTF-8 characters). */
  chunkFrames = false;
  keepaliveMs = 10_000;
  /** Events kept per run for replay; Hermes keeps 1000 (api_server_runs.py:206 BACKLOG_LIMIT). */
  backlogLimit = 1_000;
  private readonly gates = new Map<string, { open: boolean; wake: Set<() => void> }>();
  /** Steps run this much apart when they have no delay of their own (ms). */
  stepGapMs = 1;
  private nextRowId = 1;
  private closed = false;

  // ─── Sessions ──────────────────────────────────────────────────────────────

  createSession(options: { id?: string; title?: string | null; source?: string; model?: string | null; lastActive?: number } = {}): FakeSession {
    const id = options.id ?? `api_${Math.floor(now())}_${randomBytes(4).toString('hex')}`;
    const at = options.lastActive ?? now();
    const session: FakeSession = {
      id,
      title: options.title ?? null,
      source: options.source ?? 'api_server',
      model: options.model ?? null,
      startedAt: at,
      lastActive: at,
      rootId: id,
      rotatedTo: null,
      hidden: false,
      archived: false,
      inputTokens: 0,
      outputTokens: 0,
      extra: {},
    };
    this.sessions.set(id, session);
    this.rows.set(id, []);
    return session;
  }

  /** Delete a session as Hermes' own apps can: its id is fenced from then on. */
  deleteSession(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.rows.delete(session.rootId);
    this.fenced.add(id);
  }

  /** The live tip of a session id (compression moves it on). */
  resolve(id: string): FakeSession | null {
    let session = this.sessions.get(id) ?? null;
    let hops = 0;
    while (session?.rotatedTo && hops++ < 32) session = this.sessions.get(session.rotatedTo) ?? null;
    return session;
  }

  /** Compression: a new session id continues the conversation; old ids resolve to it. */
  rotate(id: string): FakeSession {
    const tip = this.resolve(id);
    if (!tip) throw new Error(`no session ${id}`);
    const next = this.createSession({ title: tip.title, source: tip.source });
    this.rows.delete(next.id);
    next.rootId = tip.rootId;
    tip.rotatedTo = next.id;
    return next;
  }

  /**
   * In-place compaction, Hermes v1.0.0's default (captures INDEX "Surprises" 22,
   * compression-inplace-*): the session keeps its id, its rows are archived (shown only with
   * `include_compacted=true`), and the active transcript is written again as new rows with new ids.
   * `rewrite` changes a row's content as the summary would; by default it is copied as it is.
   */
  compactInPlace(sessionId: string, rewrite: (row: FakeRow) => unknown = (row) => row.content): FakeRow[] {
    const tip = this.resolve(sessionId);
    if (!tip) throw new Error(`no session ${sessionId}`);
    const old = this.rows.get(tip.rootId) ?? [];
    this.compacted.set(tip.rootId, [...(this.compacted.get(tip.rootId) ?? []), ...old]);
    this.rows.set(tip.rootId, []);
    return old
      .filter((row) => row.role !== 'session_meta')
      .map((row) => this.appendRow(tip.id, {
        role: row.role,
        content: rewrite(row),
        tool_call_id: row.tool_call_id,
        tool_calls: row.tool_calls,
        tool_name: row.tool_name,
        finish_reason: row.finish_reason,
        reasoning: row.reasoning,
        reasoning_content: row.reasoning_content,
        // The copies of prompts lose `internal_notification` (compression-inplace-after-messages-old-id.json)
        display_kind: row.display_kind === 'internal_notification' ? null : row.display_kind,
      }));
  }

  /** Every row of a session's lineage, oldest first. */
  rowsOf(id: string): FakeRow[] {
    const tip = this.resolve(id);
    return tip ? this.rows.get(tip.rootId) ?? [] : [];
  }

  appendRow(sessionId: string, row: Partial<FakeRow> & { role: string }): FakeRow {
    const tip = this.resolve(sessionId);
    if (!tip) throw new Error(`no session ${sessionId}`);
    const full: FakeRow = {
      id: this.nextRowId++,
      session_id: tip.id,
      content: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: now(),
      token_count: null,
      finish_reason: null,
      reasoning: null,
      reasoning_content: null,
      display_kind: null,
      ...row,
    };
    this.rows.get(tip.rootId)!.push(full);
    tip.lastActive = full.timestamp;
    return full;
  }

  /** A finished user → reply turn in a session (seed data). */
  seedTurn(sessionId: string, prompt: string, reply: string): void {
    this.appendRow(sessionId, { role: 'user', content: prompt });
    this.appendRow(sessionId, { role: 'assistant', content: reply, finish_reason: 'stop' });
    this.appendRow(sessionId, { role: 'session_meta' });
  }

  // ─── Runs ──────────────────────────────────────────────────────────────────

  activeRuns(): number {
    return [...this.runs.values()].filter((run) => run.status === 'running' || run.status === 'waiting_for_approval' || run.status === 'stopping').length;
  }

  /** Start a scripted run; with no session id, its session is named after the run (api_server_runs.py:878). */
  startRun(sessionId: string | null, input: string): FakeRun {
    const runId = `run_${randomBytes(16).toString('hex')}`;
    const target = sessionId ?? runId;
    if (!this.resolve(target)) this.createSession({ id: target });
    const tip = this.resolve(target)!;
    const steps = this.scripts.shift() ?? this.script(input);
    const run: FakeRun = {
      id: runId,
      sessionId: tip.id,
      input,
      status: 'running',
      backlog: [],
      nextSeq: 0,
      subscribers: new Set(),
      streamForgotten: false,
      output: null,
      error: null,
      createdAt: now(),
      updatedAt: now(),
      stopRequested: false,
      wake: null,
      done: Promise.resolve(),
      generation: 1,
      pending: [],
      answers: [],
      lateSettles: [],
    };
    this.runs.set(run.id, run);
    run.done = this.play(run, steps);
    return run;
  }

  stop(run: FakeRun): void {
    if (run.status !== 'running' && run.status !== 'waiting_for_approval') return;
    run.status = 'stopping';
    run.stopRequested = true;
    run.wake?.();
  }

  /**
   * Answer a control prompt as Hermes' `POST /v1/runs/{id}/approval` or `/clarify` does
   * (gateway/platforms/api_server_authority_runs.py:114 `respond_run`; captures approvals-*,
   * clarify-error-*). Returns the HTTP status and body to send.
   */
  answerControl(runId: string, kind: 'approval' | 'clarify', body: unknown): { status: number; body: unknown } {
    const error = (status: number, code: string, message = code) => ({
      status, body: { error: { message, type: 'invalid_request_error', param: null, code } },
    });
    const run = this.runs.get(runId);
    if (!run) return error(404, 'run_not_found', `Run not found: ${runId}`);
    const field = kind === 'approval' ? 'choice' : 'answer';
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort() : [];
    if (keys.join(',') !== ['execution_generation', field, 'request_id'].sort().join(',')) return error(400, 'invalid_params');
    const { request_id: promptId, execution_generation: generation } = body as Record<string, unknown>;
    const value = (body as Record<string, unknown>)[field];
    const live = run.status === 'running' || run.status === 'waiting_for_approval';
    if (!live || generation !== run.generation) return error(409, 'stale_generation');
    const at = run.pending.findIndex((p) => p.kind === kind && p.prompt_id === promptId);
    if (at < 0 || typeof value !== 'string') return error(409, 'approval_not_pending');
    const [prompt] = run.pending.splice(at, 1);
    run.answers.push({ kind, prompt_id: prompt.prompt_id, value });
    if (run.pending.length === 0 && run.status === 'waiting_for_approval') run.status = 'running';
    this.emit(run, `${kind}.settled`, { prompt_id: prompt.prompt_id, execution_generation: prompt.execution_generation });
    run.wake?.();
    return { status: 200, body: { run_id: run.id, status: 'resolved', prompt_id: prompt.prompt_id } };
  }

  /** Raise a control prompt and wait for its answer; null when it timed out or the run stopped. */
  private async control(run: FakeRun, spec: ControlSpec): Promise<{ answer: string | null; stopped: boolean }> {
    const prompt: PendingControl = {
      kind: spec.kind,
      prompt_id: randomBytes(spec.kind === 'approval' ? 16 : 5).toString('hex'),
      execution_generation: run.generation,
      ...spec.fields,
    };
    run.pending.push(prompt);
    if (spec.kind === 'approval') run.status = 'waiting_for_approval';
    this.emit(run, `${spec.kind}.request`, { ...prompt });
    const deadline = spec.timeoutMs !== undefined ? Date.now() + spec.timeoutMs : Number.POSITIVE_INFINITY;
    const answered = () => run.answers.some((a) => a.prompt_id === prompt.prompt_id);
    while (!answered() && !run.stopRequested && !this.closed && Date.now() < deadline) {
      await this.wait(run, Math.min(60_000, Math.max(1, deadline - Date.now())));
    }
    if (answered()) return { answer: run.answers.find((a) => a.prompt_id === prompt.prompt_id)!.value, stopped: false };
    if (run.stopRequested || this.closed) return { answer: null, stopped: true };
    // Timed out: no answer; a clarify settles now, an approval when the run ends
    run.pending = run.pending.filter((p) => p !== prompt);
    if (run.pending.length === 0 && run.status === 'waiting_for_approval') run.status = 'running';
    run.answers.push({ kind: spec.kind, prompt_id: prompt.prompt_id, value: null });
    if (spec.kind === 'clarify') this.emit(run, 'clarify.settled', { prompt_id: prompt.prompt_id, execution_generation: prompt.execution_generation });
    else run.lateSettles.push(prompt);
    return { answer: null, stopped: false };
  }

  /** Let runs waiting at `{gate: name}` go on (and any that reach it later). */
  openGate(name: string): void {
    const gate = this.gate(name);
    gate.open = true;
    for (const wake of [...gate.wake]) wake();
  }

  private gate(name: string): { open: boolean; wake: Set<() => void> } {
    let gate = this.gates.get(name);
    if (!gate) {
      gate = { open: false, wake: new Set() };
      this.gates.set(name, gate);
    }
    return gate;
  }

  private waitGate(run: FakeRun, name: string): Promise<void> {
    const gate = this.gate(name);
    return new Promise((resolve) => {
      if (gate.open || run.stopRequested || this.closed) return resolve();
      const wake = () => {
        gate.wake.delete(wake);
        run.wake = null;
        resolve();
      };
      gate.wake.add(wake);
      run.wake = wake;
    });
  }

  emit(run: FakeRun, event: string, fields: Record<string, unknown> = {}): void {
    const payload = { event, run_id: run.id, timestamp: now(), ...fields };
    const item = { seq: run.nextSeq++, payload };
    run.backlog.push(item);
    if (run.backlog.length > this.backlogLimit) run.backlog.shift();
    run.updatedAt = now();
    for (const subscriber of run.subscribers) subscriber(item);
  }

  private finish(run: FakeRun, status: Exclude<RunStatus, 'running' | 'waiting_for_approval' | 'stopping'>, fields: Record<string, unknown> = {}): void {
    for (const prompt of run.lateSettles.splice(0)) {
      this.emit(run, `${prompt.kind}.settled`, { prompt_id: prompt.prompt_id, execution_generation: prompt.execution_generation });
    }
    run.pending = [];
    run.status = status;
    if (typeof fields.output === 'string') run.output = fields.output;
    if (typeof fields.error === 'string') run.error = fields.error;
    this.emit(run, `run.${status}`, fields);
    for (const subscriber of run.subscribers) subscriber('end');
  }

  private wait(run: FakeRun, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (run.stopRequested || this.closed) return resolve();
      const timer = setTimeout(() => {
        run.wake = null;
        resolve();
      }, ms);
      run.wake = () => {
        clearTimeout(timer);
        run.wake = null;
        resolve();
      };
    });
  }

  private async play(run: FakeRun, steps: Step[]): Promise<void> {
    await this.wait(run, this.stepGapMs);
    this.appendRow(run.sessionId, { role: 'user', content: run.input, display_kind: 'internal_notification' });
    let text = '';
    let toolsRan = 0;
    let openTool: { id: string; name: string; noCallId: boolean } | null = null;
    const callId = () => `call_${randomBytes(12).toString('hex')}`;
    for (const step of steps) {
      if (run.stopRequested || this.closed) break;
      if ('delay' in step) {
        await this.wait(run, step.delay);
        continue;
      }
      if ('delta' in step) {
        text += step.delta;
        this.emit(run, 'message.delta', { delta: step.delta });
      } else if ('interim' in step) {
        this.emit(run, 'message.interim', { text: step.interim, already_streamed: step.alreadyStreamed ?? false });
      } else if ('reasoning' in step && !('complete' in step)) {
        this.emit(run, 'reasoning.available', { text: step.reasoning });
      } else if ('tool' in step) {
        const id = callId();
        this.appendRow(run.sessionId, {
          role: 'assistant',
          content: step.narration ?? '',
          tool_calls: [{ id, call_id: id, response_item_id: `fc_${id.slice(5)}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args ?? { command: step.preview ?? '' }) } }],
          finish_reason: 'tool_calls',
        });
        openTool = { id, name: step.tool, noCallId: step.noCallId ?? false };
        this.emit(run, 'tool.started', { tool: step.tool, preview: step.preview ?? '', ...(step.noCallId ? {} : { tool_call_id: id }) });
        let failed = step.error ?? false;
        if (step.control) {
          const { answer, stopped } = await this.control(run, step.control);
          if (stopped) break;
          const failsOn = step.control.failsOn ?? ((a: string | null) => step.control!.kind === 'approval' && (a === null || a === 'deny'));
          if (failsOn(answer)) failed = true;
        }
        if (step.ms) await this.wait(run, step.ms);
        if (run.stopRequested || this.closed) break;
        this.appendRow(run.sessionId, {
          role: 'tool',
          content: JSON.stringify({ output: step.result ?? '', exit_code: failed ? 1 : 0, error: failed ? 'command failed' : null }),
          tool_call_id: id,
          tool_name: step.tool,
        });
        this.emit(run, 'tool.completed', { tool: step.tool, duration: (step.ms ?? 0) / 1000, error: failed, ...(step.noCallId ? {} : { tool_call_id: id }), preview: '' });
        openTool = null;
        toolsRan += 1;
        text = '';
      } else if ('steer' in step) {
        this.appendRow(run.sessionId, { role: 'user', content: `[OUT-OF-BAND USER MESSAGE] ${step.steer}`, display_kind: 'steer' });
        this.emit(run, 'run.steered', { accepted: true });
      } else if ('gate' in step) {
        await this.waitGate(run, step.gate);
      } else if ('hang' in step) {
        while (!run.stopRequested && !this.closed) await this.wait(run, 60_000);
      } else if ('complete' in step) {
        this.appendRow(run.sessionId, { role: 'assistant', content: step.complete, finish_reason: 'stop', reasoning_content: step.reasoning ?? null });
        this.appendRow(run.sessionId, { role: 'session_meta' });
        this.finish(run, 'completed', {
          output: step.complete,
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          runtime: { provider: '', model: '', route_source: 'global' },
          completed: true,
          partial: false,
          interrupted: false,
        });
        return;
      } else if ('fail' in step) {
        this.finish(run, 'failed', { error: step.fail, completed: false, partial: false, interrupted: false });
        return;
      } else if ('dropStream' in step) {
        for (const subscriber of run.subscribers) subscriber('drop');
      } else if ('forgetStream' in step) {
        run.streamForgotten = true;
        for (const subscriber of run.subscribers) subscriber('drop');
      } else if ('emit' in step) {
        this.emit(run, step.emit, step.fields ?? {});
      }
      await this.wait(run, this.stepGapMs);
    }
    if (this.closed) return;
    if (run.stopRequested) {
      let reason = 'interrupted_by_user';
      if (openTool) {
        this.appendRow(run.sessionId, {
          role: 'tool',
          content: JSON.stringify({ output: '[Command interrupted]', exit_code: 130, error: null }),
          tool_call_id: openTool.id,
          tool_name: openTool.name,
        });
        this.emit(run, 'tool.completed', { tool: openTool.name, duration: 0, error: true, ...(openTool.noCallId ? {} : { tool_call_id: openTool.id }), preview: '' });
        this.appendRow(run.sessionId, { role: 'assistant', content: '', finish_reason: 'interrupted', display_kind: 'hidden' });
        // Stopping settles the prompts the run waited on (captures approvals-stop-while-pending-events.sse)
        for (const prompt of run.pending.splice(0)) {
          this.emit(run, `${prompt.kind}.settled`, { prompt_id: prompt.prompt_id, execution_generation: prompt.execution_generation });
        }
      } else if (toolsRan === 0) {
        reason = 'interrupted_during_api_call';
        this.appendRow(run.sessionId, { role: 'assistant', content: CANNED_STOP_REPLY, display_kind: 'failed_turn' });
      }
      this.finish(run, 'cancelled', { completed: false, partial: false, interrupted: true, turn_exit_reason: reason });
      return;
    }
    // Steps ran out without an ending: complete with what was said
    this.appendRow(run.sessionId, { role: 'assistant', content: text, finish_reason: 'stop' });
    this.finish(run, 'completed', { output: text, completed: true, partial: false, interrupted: false });
  }

  close(): void {
    this.closed = true;
    for (const gate of this.gates.values()) for (const wake of [...gate.wake]) wake();
    for (const run of this.runs.values()) {
      run.wake?.();
      for (const subscriber of run.subscribers) subscriber('drop');
    }
  }
}
