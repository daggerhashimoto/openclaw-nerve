/**
 * Questions: a Hermes run's `clarify` prompts as Nerve's question form. Methods `question.list`
 * and `question.resolve`, events `question.requested` and `question.resolved`, in the shapes of
 * QuestionRecord, QuestionResolveParams/Result and QuestionResolvedEvent of
 * @openclaw/gateway-protocol 2026.12.2, as Nerve reads them (src/features/questions/
 * questionModel.ts, useQuestions.ts).
 *
 * - A run the sidecar started asks with `clarify.request` on its event stream (seen here through
 *   `ctx.runs.onEvent`). Each prompt becomes one pending question with one part (Hermes asks one
 *   question per prompt, clarifyPrompts.ts), sent as `question.requested` to the connections that
 *   may answer questions and listed by `question.list` until it ends.
 * - `question.resolve` answers through POST /v1/runs/{id}/clarify with exactly `{request_id,
 *   execution_generation, answer}` (api_server_authority_runs.py:114-123). A skip sends the empty
 *   answer, which Hermes takes as "skipped" (session_pending_controls.py:102-103). A question is
 *   answered once: a second answer while the first is on its way is refused, and Hermes refuses
 *   one for a prompt that is no longer pending (409 `approval_not_pending` or `stale_generation`,
 *   test/fixtures/questions-clarify-choice-respond-again.json, questions-clarify-error-stale-generation.json).
 * - A question ends when it is answered or skipped here, when Hermes settles it without an answer
 *   (`clarify.settled`: its clarify timeout, 90 s by default, after which the turn goes on without
 *   an answer, test/fixtures/questions-clarify-unanswered.sse; or a stop, which settles the prompt and
 *   cancels the run), and when its run ends. An unanswered settle is reported `cancelled` when the
 *   run then ends cancelled (a stop) and `expired` otherwise. A question is reported `answered`
 *   (or skipped) only when Hermes says it took the answer: its 200 `resolved` reply, or, after an
 *   answer it did not reply to, what it recorded (`verify`). `clarify.settled` carries only
 *   `{prompt_id, execution_generation}` whether the prompt was answered or timed out
 *   (test/fixtures/questions-clarify-choice.sse, questions-clarify-unanswered.sse), so after such an answer
 *   only the clarify tool's result in the transcript tells what Hermes took. The next question of
 *   the same call does not: Hermes asks it after any answer or skip, from any client.
 * - After a restart the sidecar resumes its runs, and Hermes replays their events (runManager.ts):
 *   replayed prompts are taken back silently, then checked against the run's `pending_controls`
 *   (GET /v1/runs/{id}, test/fixtures/questions-clarify-choice-run-waiting.json), which is what Hermes
 *   still waits on; those are sent again. The runs the sidecar was following are checked that way
 *   at startup too, in case Hermes' 1000-event backlog no longer holds the prompt; at most
 *   MAX_RECONCILES at a time, the rest wait their turn.
 * - A question's run is one the run manager holds (`ctx.runs.activeRuns()`); every such run ends
 *   with one end-of-run event, Hermes' own or one the run manager makes (runManager.ts
 *   RunEventListener), which ends the run's questions.
 * - Only runs the sidecar started are watched. A question asked in a run started elsewhere (the
 *   Hermes CLI, another API client) does not reach Nerve.
 *
 * The group runs only when clarify can happen (`enabled`): Hermes' API platform leaves the clarify
 * tool out unless its config adds it (tools/toolsets.py:210-213; without it no `clarify.request`
 * ever comes, test/fixtures/questions-clarify-default-off-api-server.sse). See docs/questions.md.
 */
import { HermesError } from '../hermes/http.js';
import { TERMINAL_RUN_EVENTS, TERMINAL_RUN_STATUSES, type HermesRunEvent } from '../hermes/types.js';
import type { RunRef } from '../core/runManager.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { requiredString } from '../protocol/params.js';
import { scopeAllows } from '../protocol/scopes.js';
import { defineSettings } from '../settings.js';
import {
  clarifyAvailability,
  fromHermesTime,
  hermesAnswer,
  mapClarifyPrompt,
  QUESTION_ID,
  questionIdFor,
  readAnswerValues,
  readClarifyPrompt,
  openClarifyCallFor,
  readClarifyResult,
  waitMs,
  type ClarifyPrompt,
  type MappedQuestion,
  type QuestionItem,
} from './clarifyPrompts.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

export const settings = defineSettings('questions', (read) => ({
  /**
   * `auto`: on when Hermes' toolsets show clarify on the API platform (or cannot be read), off
   * when they show it off. `on` and `off` decide without asking.
   */
  mode: read.oneOf('HERMES_SIDECAR_QUESTIONS', ['auto', 'on', 'off'] as const, 'auto'),
  /** Hermes' `agent.clarify_timeout` (90 s by default, hermes_cli/config_defaults.py:219); 0: no limit. */
  timeoutS: read.integer('HERMES_SIDECAR_QUESTIONS_TIMEOUT_S', { default: 90, min: 0, max: 86_400 }),
  /** How often active runs are checked against Hermes' `pending_controls`. */
  reconcileMs: read.integer('HERMES_SIDECAR_QUESTIONS_RECONCILE_MS', { default: 15_000, min: 1_000, max: 600_000 }),
}));

/** The scope OpenClaw gives question methods and events (the manifest's, from the published schema). */
const QUESTIONS_SCOPE = 'operator.questions';
/** How long `enabled` asks Hermes before it decides without an answer (startup waits 5 s at most). */
const PROBE_MS = 3_000;
/** Pending questions kept; Hermes asks one at a time per run, and runs are one per session. */
const MAX_PENDING = 256;
/** Ended question ids remembered, so a late or replayed prompt is not taken back. */
const MAX_ENDED = 512;
/**
 * Runs checked against `pending_controls` at the same time; more wait their turn. Small: the Hermes
 * client's requests share a pool of 32 sockets (hermes/http.ts), answers and other groups' calls too.
 */
export const MAX_RECONCILES = 8;
/** Runs waiting for a check; the run manager holds far fewer runs than this (state.ts maxRuns). */
const MAX_WAITING_RECONCILES = 4_096;
/** A check Hermes could not answer is tried again after this times the attempt, this many times in all. */
const RECONCILE_RETRY_MS = 1_000;
const RECONCILE_ATTEMPTS = 5;
/** A replayed prompt is checked once its replay burst is over. */
const REPLAY_CHECK_MS = 50;
/**
 * A question Hermes still waits on gets more time this long after its `expiresAtMs`: before Nerve
 * ends it, 2 s after (src/features/questions/useQuestions.ts), and after Hermes' settle when the
 * setting matches Hermes' clarify timeout (the settle comes about at `expiresAtMs`).
 */
const RENEW_AFTER_MS = 500;
/** After an unanswered settle, how long the run's next event may take to tell a stop from a timeout. */
const SETTLE_DECIDE_MS = 2_000;
/**
 * After a settle that follows an answer Hermes did not confirm, the transcript is read for the
 * clarify tool's result this many times, this far apart: Hermes writes the tool row right after the
 * prompt settles (agent/tool_executor.py:205-218 flushes it before `tool.completed`).
 */
const VERIFY_ATTEMPTS = 8;
const VERIFY_RETRY_MS = 400;
/**
 * The result is written when the whole clarify call ends, after its last question
 * (tools/clarify_tool.py:145-149, gateway/run_turn_runner.py:745-760): the read waits for the
 * call's end (`tool.completed`, or the run's end) this long at most.
 */
const VERIFY_WAIT_MS = 10 * 60_000;
/**
 * How long a `question.resolve` takes at most when it ends up waiting for that read, counted from
 * the request's start (its POST to Hermes included); then it answers that the outcome follows.
 * Well inside the 30 s Nerve gives a request (src/hooks/useWebSocket.ts RPC_TIMEOUT_MS).
 */
const ANSWER_BUDGET_MS = 10_000;
/** Rows read for the tool result: the newest page, which holds the call and its result. */
const VERIFY_ROWS = 100;
/** Events that come between a settle and what tells why it settled (the clarify tool's own end, for one). */
const NOT_DECISIVE = new Set(['tool.completed', 'approval.settled', 'clarify.settled', 'replay.truncated']);

type Outcome =
  | { status: 'answered'; answers: Record<string, string[]> }
  | { status: 'cancelled' }
  | { status: 'expired' };

interface Entry {
  id: string;
  /** The run as Nerve knows it (its send's idempotency key), its session and its Hermes run. */
  run: RunRef;
  promptId: string;
  generation: number;
  mapped: MappedQuestion;
  createdAtMs: number;
  /** Whether `createdAtMs` is when Hermes asked (not when the sidecar found the prompt in pending_controls). */
  timeKnown: boolean;
  expiresAtMs: number;
  waitMs: number;
  /**
   * pending: answerable; answering: an answer is on its way; settling: Hermes settled it, the reason
   * is not known yet; verifying: Hermes settled it after an answer it did not confirm, and its
   * transcript is read for what it took.
   */
  phase: 'pending' | 'answering' | 'settling' | 'verifying';
  /** The prompt's question as Hermes sent it, to find it among the tool result's responses. */
  rawQuestion: string;
  /** The clarify tool call that asked it (`tool.started` before it), when the sidecar saw it. */
  toolCallId: string | null;
  /** Which question of that call it is (Hermes asks them one at a time, in order), when known. */
  questionIndex: number | null;
  /**
   * An answer sent here that Hermes did not reply to (the connection broke, or the request timed
   * out): Hermes may have taken it. A settle then reads what Hermes took (`verify`).
   */
  unconfirmed: Outcome | null;
  /** Its clarify call ended (`tool.completed`), or its run did: the call's result is written. */
  callEnded: boolean;
  /** The run was stopped. */
  stopSeen: boolean;
  /** The read of what Hermes took, once started: how the question ended, and whether Hermes said so. */
  verifying: Promise<{ outcome: Outcome; taken: boolean }> | null;
  /** Cuts a pause of that read short (a later event may have told). */
  wake: (() => void) | null;
  /** A client may have seen it, so its end is sent. */
  announced: boolean;
  /** When the sidecar learned of it: a pending_controls read started before this does not end it. */
  seenAt: number;
  /** Hermes settled it while an answer was on its way: whether that answer counted is the reply's to say. */
  settledWhileAnswering: boolean;
  /** How its run ended while an answer was on its way (a stop: cancelled), if it did. */
  runEndWhileAnswering: 'cancelled' | 'expired' | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Gives the question more time once its `expiresAtMs` passed and Hermes still waits (renew). */
  renewTimer: ReturnType<typeof setTimeout> | null;
}

/** The pending questions of one sidecar. */
class QuestionDesk {
  private readonly entries = new Map<string, Entry>();
  private readonly ended = new Set<string>();
  private readonly reconciling = new Map<string, { again: boolean }>();
  /** Each run's clarify tool call going on, and how many of its questions Hermes asked so far. */
  private readonly calls = new Map<string, { id: string | null; asked: number }>();
  /** Clarify events seen per run (a call started, a question asked or settled): a read across one is stale. */
  private readonly clarifySteps = new Map<string, number>();
  /** Runs whose check waits for a free slot, oldest first, with the attempt it will be. */
  private readonly waitingReconciles = new Map<string, { run: RunRef; attempt: number }>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private readonly ctx: SidecarContext;
  private readonly timeoutS: number;
  private readonly reconcileMs: number;

  constructor(ctx: SidecarContext, timeoutS: number, reconcileMs: number) {
    this.ctx = ctx;
    this.timeoutS = timeoutS;
    this.reconcileMs = reconcileMs;
  }

  start(): () => void {
    // A synthesized end (runManager.ts notifyEnd) ends a run's questions like Hermes' own
    const off = this.ctx.runs.onEvent((run, event, info) => this.onEvent(run, event, info.replayed));
    // Runs that were going when the sidecar stopped: what they wait on is in their pending_controls
    for (const run of this.ctx.state.allRuns()) {
      this.scheduleReconcile({ runId: run.runId, sessionKey: run.sessionKey, hermesRunId: run.hermesRunId }, 0);
    }
    this.reconcileTimer = setInterval(() => this.reconcileActiveRuns(), this.reconcileMs);
    this.reconcileTimer.unref();
    return () => {
      off();
      this.close();
    };
  }

  private reconcileActiveRuns(): void {
    if (this.closed) return;
    if (this.ctx.hub.readyCount === 0 && this.entries.size === 0) return;
    for (const run of this.ctx.runs.activeRuns()) {
      this.scheduleReconcile(run, 0);
    }
  }

  // ─── Methods ───────────────────────────────────────────────────────────────

  list(): { questions: Record<string, unknown>[] } {
    this.sweep();
    const now = Date.now();
    // A replayed prompt is not shown before its run's check says Hermes still waits on it: the
    // replay may not have reached its settle yet. The check announces it (or, when Hermes cannot be
    // asked, shows it anyway). A question Hermes settled stays listed until its outcome is sent: a
    // tab that lists meanwhile would drop it and could not show that outcome
    // (src/features/questions/questionModel.ts applyPendingList, applyResolved). Answering it then
    // is refused, or told the outcome.
    const listed = [...this.entries.values()]
      .filter((entry) => entry.announced)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
    return { questions: listed.map((entry) => this.record(entry, now)) };
  }

  async resolve(params: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    const id = requiredString(params, 'id', { maxLength: 256 });
    const skip = params.cancel === true;
    let values: string[] = [];
    if (!skip) {
      if (params.cancel !== undefined && params.cancel !== false) throw invalidRequest('cancel must be true to skip the question');
      const read = readAnswerValues(params.answers);
      if ('error' in read) throw invalidRequest(read.error);
      values = read.values;
    }
    const entry = this.entries.get(id);
    if (!entry || entry.phase === 'settling') throw gone();
    // Before the run's liveness: an answer on its way may have ended the run, and its reply says how the question ended
    if (entry.phase === 'answering') throw invalidRequest('this question is already being answered');
    // Hermes settled it after an answer it did not confirm: this answer is told what Hermes took
    if (entry.verifying) return this.answerOf(entry, entry.verifying, startedAt);
    if (!this.runAlive(entry)) {
      if (entry.unconfirmed) return this.answerOf(entry, this.verify(entry, 'expired'), startedAt);
      this.end(entry, { status: 'expired' });
      throw gone();
    }
    let answer = '';
    let sent: string[] = [];
    if (!skip) {
      const built = hermesAnswer(entry.mapped, values);
      if ('error' in built) throw invalidRequest(built.error);
      answer = built.answer;
      sent = built.values;
    }
    // The values the answer Hermes gets is made of (empty ones left out); Hermes gets the answer as
    // given, clients get it scrubbed (an option's value is unchanged)
    const outcome: Outcome = skip ? { status: 'cancelled' } : { status: 'answered', answers: { [QUESTION_ID]: sent.map((v) => this.ctx.scrub(v)) } };
    entry.phase = 'answering';
    entry.settledWhileAnswering = false;
    entry.runEndWhileAnswering = null;
    // The answer's request owns the question until Hermes replies; this request answers within its
    // budget either way, and the outcome follows as question.resolved
    const work = this.send(entry, answer, outcome, startedAt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, startedAt + ANSWER_BUDGET_MS - Date.now())); });
    const done = await Promise.race([work.then((result) => ({ result })), late]);
    if (timer) clearTimeout(timer);
    if (done) return done.result;
    work.catch(() => {});
    throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes has not said yet whether it took the answer; the outcome will follow', { retryable: true });
  }

  /** Send an answer to Hermes and end the question by its reply: the rest of `resolve`. */
  private async send(entry: Entry, answer: string, outcome: Outcome, startedAt: number): Promise<Record<string, unknown>> {
    let status: string;
    try {
      ({ status } = await this.ctx.hermes.runs.clarify(entry.run.hermesRunId, {
        promptId: entry.promptId,
        executionGeneration: entry.generation,
        answer,
      }));
    } catch (err) {
      if (err instanceof HermesError && err.kind === 'http' && (err.status === 404 || err.status === 409)) {
        // Not pending any more (answered elsewhere, timed out, the run stopped or is gone): this
        // answer did not count, but an earlier one Hermes did not confirm may have
        if (entry.unconfirmed) return this.answerOf(entry, this.verify(entry, entry.runEndWhileAnswering ?? 'expired'), startedAt);
        this.end(entry, { status: entry.runEndWhileAnswering ?? 'expired' });
        throw gone();
      }
      // Any other failure: Hermes did not confirm the answer, so it is not reported as given. A
      // reply (400, 429, 5xx) says Hermes did not take it; without one (network, timeout) it may
      // have, and nothing Hermes sends later tells (a settle looks the same either way)
      const replied = err instanceof HermesError && err.kind === 'http';
      if (!replied) {
        this.ctx.log.warn('a clarify answer was not confirmed by Hermes', { runId: entry.run.runId, error: err });
        // Hermes may have taken it: when the prompt settles, what Hermes took is read (verify)
        entry.unconfirmed = outcome;
      }
      entry.phase = 'pending';
      if (entry.runEndWhileAnswering || entry.settledWhileAnswering) {
        const fallback = entry.runEndWhileAnswering ?? 'expired';
        entry.settledWhileAnswering = false;
        if (entry.unconfirmed) return this.answerOf(entry, this.verify(entry, fallback), startedAt);
        if (entry.runEndWhileAnswering) this.end(entry, { status: fallback });
        else this.settle(entry);
        throw new MethodError(ErrorCodes.NOT_FOUND, 'this question is no longer pending; Hermes did not confirm the answer');
      }
      if (replied) throw err;
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes did not confirm the answer; try again', { retryable: true });
    }
    if (status !== 'resolved') {
      // 200 `already_resolved`: it ended between Hermes' check and the answer (session_pending_controls.py:80-81)
      if (entry.unconfirmed) return this.answerOf(entry, this.verify(entry, entry.runEndWhileAnswering ?? 'expired'), startedAt);
      this.end(entry, { status: entry.runEndWhileAnswering ?? 'expired' });
      throw gone();
    }
    this.end(entry, outcome);
    return resultOf(outcome);
  }

  // ─── Run events ────────────────────────────────────────────────────────────

  private onEvent(run: RunRef, event: HermesRunEvent, replayed: boolean): void {
    if (this.closed) return;
    if ((event.event === 'tool.started' && event.tool === 'clarify') || event.event === 'clarify.request' || event.event === 'clarify.settled') {
      this.clarifySteps.set(run.hermesRunId, (this.clarifySteps.get(run.hermesRunId) ?? 0) + 1);
    }
    if (event.event === 'tool.started' && event.tool === 'clarify') {
      // Its questions come one at a time, in order (gateway/run_turn_runner.py:745-760)
      this.calls.set(run.hermesRunId, { id: typeof event.tool_call_id === 'string' ? event.tool_call_id : null, asked: 0 });
      return;
    }
    if (event.event === 'clarify.request') {
      this.onRequest(run, event, replayed);
      return;
    }
    if (event.event === 'clarify.settled') {
      this.onSettled(run, event);
      return;
    }
    if (event.event === 'replay.truncated') {
      this.scheduleReconcile(run, 0);
      return;
    }
    if (TERMINAL_RUN_EVENTS.has(event.event)) {
      this.calls.delete(run.hermesRunId);
      this.clarifySteps.delete(run.hermesRunId);
    }
    if (this.entries.size === 0) return;
    // After a stop the run ends cancelled; after a timeout the turn goes on (questions-clarify-unanswered.sse)
    const stopped = event.event === 'run.cancelled' || event.event === 'run.interrupted';
    const callEnd = event.event === 'tool.completed' && event.tool === 'clarify' ? (typeof event.tool_call_id === 'string' ? event.tool_call_id : '') : null;
    for (const entry of this.ofRun(run.hermesRunId)) {
      if (stopped) entry.stopSeen = true;
      // Its call's result is written now (a call whose id is not known: any clarify call's end)
      if (TERMINAL_RUN_EVENTS.has(event.event) || (callEnd !== null && (entry.toolCallId === null || callEnd === '' || callEnd === entry.toolCallId))) entry.callEnded = true;
      // What a read of the transcript waits for may be there now
      entry.wake?.();
    }
    if (NOT_DECISIVE.has(event.event)) return;
    for (const entry of this.ofRun(run.hermesRunId)) {
      if (entry.phase === 'settling') this.finish(entry, stopped ? 'cancelled' : 'expired');
    }
    if (TERMINAL_RUN_EVENTS.has(event.event)) {
      // Hermes settles a run's prompts before it ends; this catches one it did not
      for (const entry of this.ofRun(run.hermesRunId)) {
        if (entry.phase === 'pending') this.finish(entry, stopped ? 'cancelled' : 'expired');
        // Its answer's reply says whether it counted; if not, this is how the question ended
        else if (entry.phase === 'answering') entry.runEndWhileAnswering = stopped ? 'cancelled' : 'expired';
      }
    }
  }

  private onRequest(run: RunRef, event: HermesRunEvent, replayed: boolean): void {
    const prompt = readClarifyPrompt(event);
    if (!prompt) {
      this.ctx.log.warn('Hermes sent a clarify request the sidecar cannot read', { runId: run.runId });
      return;
    }
    const id = questionIdFor(run.hermesRunId, prompt.promptId);
    const now = Date.now();
    const call = this.calls.get(run.hermesRunId);
    const index = call ? call.asked++ : null;
    const callId = call?.id ?? null;
    const known = this.entries.get(id);
    if (known) {
      // Found in pending_controls first: the replayed event says when it was asked, and in which call
      if (replayed && !known.timeKnown) {
        known.createdAtMs = fromHermesTime(event.timestamp, now);
        known.expiresAtMs = known.createdAtMs + known.waitMs;
        known.timeKnown = true;
      }
      if (known.toolCallId === null && callId !== null) {
        known.toolCallId = callId;
        known.questionIndex = index;
      }
      return;
    }
    if (this.ended.has(id)) return;
    const entry = this.add(run, prompt, replayed ? fromHermesTime(event.timestamp, now) : now, true);
    entry.toolCallId = callId;
    entry.questionIndex = callId === null ? null : index;
    // A replayed prompt may have been settled later in the replay: Hermes' pending_controls says
    if (replayed) this.scheduleReconcile(run, REPLAY_CHECK_MS);
    else this.announce(entry);
  }

  private onSettled(run: RunRef, event: HermesRunEvent): void {
    if (typeof event.prompt_id !== 'string') return;
    const id = questionIdFor(run.hermesRunId, event.prompt_id);
    const entry = this.entries.get(id);
    if (!entry) {
      this.remember(id);
      return;
    }
    if (entry.phase === 'answering') {
      entry.settledWhileAnswering = true;
      return;
    }
    if (entry.phase === 'settling' || entry.phase === 'verifying') return;
    this.settle(entry);
  }

  /** Hermes settled a pending question without a confirmed answer: timed out, or withdrawn by a stop. */
  private settle(entry: Entry): void {
    if (this.entries.get(entry.id) !== entry || entry.phase !== 'pending') return;
    // An answer sent here may be what settled it: read what Hermes took
    if (entry.unconfirmed) {
      void this.verify(entry, 'expired');
      return;
    }
    if (!entry.announced) {
      this.end(entry, { status: 'expired' });
      return;
    }
    // The run's next event tells which
    entry.phase = 'settling';
    entry.timer = this.later(SETTLE_DECIDE_MS, () => {
      entry.timer = null;
      if (this.entries.get(entry.id) === entry) this.finish(entry, 'expired');
    });
  }

  /**
   * A question ends without an answer confirmed here: as `fallback`, unless an answer sent here
   * that Hermes did not confirm is pending, in which case what Hermes took is read first.
   */
  private finish(entry: Entry, fallback: 'expired' | 'cancelled'): void {
    if (entry.unconfirmed) void this.verify(entry, fallback);
    else this.end(entry, { status: fallback });
  }

  /**
   * End a question Hermes settled after an answer sent here that it did not confirm, as what Hermes
   * took. The settle event is the same for an answer and a timeout (questions-clarify-choice.sse
   * and questions-clarify-unanswered.sse). The next question in the same call is no proof either:
   * Hermes asks it after any answer or skip (gateway/run_turn_runner.py:745-760), from this sidecar or
   * another client (gateway/session_pending_controls.py:76-112), so it does not say which answer
   * counted. What does is the clarify tool's result in the transcript, written when the call ends:
   * its `status` and `user_response` for this question. Without it, `fallback` (`cancelled` if the
   * run was stopped). Resolves with how it ended; a second call shares the read.
   */
  private verify(entry: Entry, fallback: 'expired' | 'cancelled'): Promise<{ outcome: Outcome; taken: boolean }> {
    if (entry.verifying) return entry.verifying;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.timers.delete(entry.timer);
      entry.timer = null;
    }
    entry.phase = 'verifying';
    entry.verifying = (async () => {
      let taken: Outcome | null = null;
      try {
        taken = await this.readTaken(entry);
      } catch (err) {
        this.ctx.log.warn('could not read what Hermes took for a clarify answer it did not confirm', { runId: entry.run.runId, error: err });
      }
      const outcome: Outcome = taken ?? { status: entry.stopSeen ? 'cancelled' : fallback };
      this.end(entry, outcome);
      return { outcome, taken: taken !== null };
    })();
    return entry.verifying;
  }

  /** What Hermes took for the question (see `verify`), or null when nothing says. */
  private async readTaken(entry: Entry): Promise<Outcome | null> {
    // The call's result is written when its last question is done
    const deadline = Date.now() + VERIFY_WAIT_MS;
    while (!entry.callEnded && !this.closed && this.followed(entry.run) && Date.now() < deadline) {
      await this.pause(entry, Math.min(5_000, deadline - Date.now()));
    }
    let sessionId: string | null = null;
    for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.pause(entry, VERIFY_RETRY_MS);
      if (this.closed) return null;
      try {
        sessionId ??= (await this.ctx.hermes.runs.status(entry.run.hermesRunId)).session_id ?? null;
        if (!sessionId) return null;
        const found = await this.toolResult(sessionId, entry);
        if (found !== 'not yet') return found;
      } catch (err) {
        // Hermes no longer knows the run or its session: nothing to read
        if (err instanceof HermesError && err.kind === 'http' && err.status === 404) return null;
        if (attempt === VERIFY_ATTEMPTS - 1) throw err;
      }
    }
    return null;
  }

  /**
   * The question's outcome from the clarify tool's result row; 'not yet' while the call has no
   * result row, null when the row says nothing for it (it was not answered, or it cannot be read).
   */
  private async toolResult(sessionId: string, entry: Entry): Promise<Outcome | null | 'not yet'> {
    // Only the question's own call says what it took: one the sidecar does not know is not guessed
    const callId = entry.toolCallId;
    if (callId === null) return null;
    const { rows } = await this.ctx.hermes.sessions.messages(sessionId, { limit: VERIFY_ROWS });
    const results = rows.filter((row) => row.role === 'tool' && row.tool_call_id === callId);
    if (results.length === 0) return 'not yet';
    for (const row of results) {
      const read = readClarifyResult(row.content, entry.mapped, entry.questionIndex, entry.rawQuestion, this.ctx.scrub);
      if (!read) continue;
      if (read.status === 'answered') return { status: 'answered', answers: { [QUESTION_ID]: read.values } };
      return read.status === 'skipped' ? { status: 'cancelled' } : null;
    }
    return null;
  }

  /** Wait `ms`, or less when an event wakes the entry's read. */
  private pause(entry: Entry, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.later(ms, () => done());
      const done = () => {
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(timer);
        }
        if (entry.wake === done) entry.wake = null;
        resolve();
      };
      if (!timer) {
        resolve();
        return;
      }
      entry.wake = done;
    });
  }

  /**
   * The answer to a `question.resolve` whose question ended in a read of what Hermes took: what it
   * took (an answer, or a skip), else "no longer pending".
   */
  private async answerOf(entry: Entry, read: Promise<{ outcome: Outcome; taken: boolean }>, startedAt: number): Promise<Record<string, unknown>> {
    this.ctx.log.debug('an answer waits for what Hermes took', { runId: entry.run.runId });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The read goes on past the budget; its outcome then comes as question.resolved
    const left = Math.max(0, startedAt + ANSWER_BUDGET_MS - Date.now());
    const done = await Promise.race([
      read,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); }),
    ]);
    if (timer) clearTimeout(timer);
    // Its clarify call goes on (a later question waits): the outcome comes as question.resolved
    if (!done) throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes has not said yet whether it took the answer; the outcome will follow', { retryable: true });
    if (!done.taken || done.outcome.status === 'expired') throw gone();
    return resultOf(done.outcome);
  }

  // ─── After a restart, and runs that ended unseen ───────────────────────────

  private scheduleReconcile(run: RunRef, delayMs: number, attempt = 0): void {
    if (this.closed) return;
    const slot = this.reconciling.get(run.hermesRunId);
    if (slot) {
      slot.again = true;
      return;
    }
    if (this.reconciling.size >= MAX_RECONCILES) {
      // Checked when a slot frees (startNextReconcile); one wait per run
      if (this.waitingReconciles.has(run.hermesRunId)) return;
      if (this.waitingReconciles.size >= MAX_WAITING_RECONCILES) {
        this.ctx.log.warn('too many runs wait for their pending questions to be checked; one is not checked', { runId: run.runId });
        return;
      }
      this.waitingReconciles.set(run.hermesRunId, { run, attempt });
      return;
    }
    const fresh = { again: false };
    this.reconciling.set(run.hermesRunId, fresh);
    const timer = this.later(delayMs, () => {
      void this.reconcile(run, fresh, attempt)
        .catch((err) => this.ctx.log.error('checking a run\'s pending questions failed', { runId: run.runId, error: err }))
        .finally(() => {
          this.reconciling.delete(run.hermesRunId);
          this.startNextReconcile();
        });
    });
    if (!timer) this.reconciling.delete(run.hermesRunId);
  }

  /** Start the checks that waited for a slot, oldest first. */
  private startNextReconcile(): void {
    while (!this.closed && this.reconciling.size < MAX_RECONCILES && this.waitingReconciles.size > 0) {
      const [id, { run, attempt }] = this.waitingReconciles.entries().next().value as [string, { run: RunRef; attempt: number }];
      this.waitingReconciles.delete(id);
      this.scheduleReconcile(run, 0, attempt);
    }
  }

  private async reconcile(run: RunRef, slot: { again: boolean }, attempt: number): Promise<void> {
    let answered: boolean;
    do {
      slot.again = false;
      answered = await this.reconcileOnce(run);
    } while (slot.again && !this.closed);
    // Hermes could not be asked: try again a few times while the run goes on
    if (!answered && attempt + 1 < RECONCILE_ATTEMPTS && this.followed(run)) {
      this.later(RECONCILE_RETRY_MS * (attempt + 1), () => this.scheduleReconcile(run, 0, attempt + 1));
    }
  }

  /**
   * Make the run's questions what Hermes waits on now (`pending_controls`), and send what is new.
   * Resolves false when Hermes could not be asked.
   */
  private async reconcileOnce(run: RunRef): Promise<boolean> {
    const started = Date.now();
    if (!this.followed(run)) {
      // A run the sidecar dropped at startup (its send was gone) or one that ended meanwhile
      for (const entry of this.ofRun(run.hermesRunId)) if (entry.phase === 'pending' || entry.phase === 'settling') this.finish(entry, 'expired');
      return true;
    }
    let pending: ClarifyPrompt[];
    let stopped = false;
    let sessionId: string | null = null;
    try {
      const status = await this.ctx.hermes.runs.status(run.hermesRunId);
      sessionId = status.session_id ?? null;
      const live = !TERMINAL_RUN_STATUSES.has(status.status);
      stopped = status.status === 'cancelled' || status.status === 'interrupted';
      const controls: unknown[] = Array.isArray(status.pending_controls) ? status.pending_controls.slice(0, 64) : [];
      pending = live ? controls.map(readClarifyPrompt).filter((p): p is ClarifyPrompt => p !== null) : [];
    } catch (err) {
      if (this.closed) return true;
      if (err instanceof HermesError && err.kind === 'http' && err.status === 404) {
        // Hermes no longer knows the run: nothing of it can be answered
        pending = [];
      } else {
        // Hermes cannot be asked: what the replay rebuilt is the best there is, so show it rather than hide it
        this.ctx.log.warn('could not read a run\'s pending questions', { runId: run.runId, error: err });
        for (const entry of this.ofRun(run.hermesRunId)) if (entry.phase === 'pending' && !entry.announced) this.announce(entry);
        return false;
      }
    }
    if (this.closed || !this.followed(run)) return true;
    let bindFailed = false;
    const waiting = new Set<string>();
    for (const prompt of pending) {
      const id = questionIdFor(run.hermesRunId, prompt.promptId);
      waiting.add(id);
      if (this.ended.has(id)) continue;
      // Not in the replay (Hermes keeps the last 1000 events): when it was asked is not known
      const entry = this.entries.get(id) ?? this.add(run, prompt, Date.now(), false);
      // Its call, while Hermes still waits on it, so what it took can be read later; a read that
      // failed is tried again with the check (Hermes still lists the prompt then, or it is not bound)
      if (entry.toolCallId === null && sessionId !== null && !(await this.bindCall(entry, sessionId))) bindFailed = true;
      if (this.closed || this.entries.get(id) !== entry) continue;
      if (entry.phase === 'pending' && !entry.announced) this.announce(entry);
    }
    for (const entry of this.ofRun(run.hermesRunId)) {
      if (waiting.has(entry.id) || entry.phase !== 'pending' || entry.seenAt >= started) continue;
      // Settled while the sidecar was not looking
      this.finish(entry, stopped ? 'cancelled' : 'expired');
    }
    // A question whose call could not be found is looked for again (reconcile's retry)
    return !bindFailed;
  }

  /**
   * Tie a question the run's events did not place (found in `pending_controls`, its call's start not
   * replayed) to its clarify call: the newest clarify call in the transcript with no result yet,
   * when it asks this question (openClarifyCallFor). A read across a clarify event of the run is
   * not kept. Resolves false when it is worth trying again (the transcript could not be read, or the
   * read went stale while the question still waits), else true.
   */
  private async bindCall(entry: Entry, sessionId: string): Promise<boolean> {
    const steps = this.clarifySteps.get(entry.run.hermesRunId) ?? 0;
    try {
      const { rows } = await this.ctx.hermes.sessions.messages(sessionId, { limit: VERIFY_ROWS });
      // Hermes moved on while the transcript was read (the question was answered or settled, or
      // another clarify call started): its newest open call may no longer be this question's
      const moved = (this.clarifySteps.get(entry.run.hermesRunId) ?? 0) !== steps;
      const current = !this.closed && this.entries.get(entry.id) === entry && entry.toolCallId === null;
      if (!current || entry.phase !== 'pending' || entry.unconfirmed) return true;
      // A stale read whose question still waits, unbound: the check reads pending_controls and the
      // transcript again (a replayed event, say, came during the read)
      if (moved) return false;
      // Only a call that asks this question: one asking something else means Hermes moved on
      const call = openClarifyCallFor(rows, entry.rawQuestion);
      if (call) {
        entry.toolCallId = call.id;
        entry.questionIndex = call.index;
      }
      return true;
    } catch (err) {
      this.ctx.log.debug('could not find the clarify call of a question', { runId: entry.run.runId, error: err });
      return false;
    }
  }

  /** Whether the run manager still holds a run: it lets a run go once it ended (runManager.ts settle). */
  private followed(run: RunRef): boolean {
    return this.ctx.runs.activeRuns().some((live) => live.runId === run.runId && live.hermesRunId === run.hermesRunId);
  }

  private runAlive(entry: Entry): boolean {
    return this.followed(entry.run);
  }

  /**
   * End the questions of runs the run manager no longer holds. Every run's end comes as an event,
   * so this only guards a list or an answer against a run let go some other way (shutdown).
   */
  private sweep(): void {
    if (this.entries.size === 0) return;
    const live = new Set(this.ctx.runs.activeRuns().map((run) => `${run.runId}\n${run.hermesRunId}`));
    for (const entry of [...this.entries.values()]) {
      if ((entry.phase === 'pending' || entry.phase === 'settling') && !live.has(`${entry.run.runId}\n${entry.run.hermesRunId}`)) this.finish(entry, 'expired');
    }
  }

  // ─── The registry ──────────────────────────────────────────────────────────

  private add(run: RunRef, prompt: ClarifyPrompt, createdAtMs: number, timeKnown: boolean): Entry {
    const wait = waitMs(prompt, this.timeoutS);
    const entry: Entry = {
      id: questionIdFor(run.hermesRunId, prompt.promptId),
      run,
      promptId: prompt.promptId,
      generation: prompt.generation,
      mapped: mapClarifyPrompt(prompt, this.ctx.scrub),
      createdAtMs,
      timeKnown,
      expiresAtMs: createdAtMs + wait,
      waitMs: wait,
      phase: 'pending',
      rawQuestion: prompt.question,
      toolCallId: null,
      questionIndex: null,
      unconfirmed: null,
      callEnded: false,
      stopSeen: false,
      verifying: null,
      wake: null,
      announced: false,
      seenAt: Date.now(),
      settledWhileAnswering: false,
      runEndWhileAnswering: null,
      timer: null,
      renewTimer: null,
    };
    this.entries.set(entry.id, entry);
    if (this.entries.size > MAX_PENDING) {
      const oldest = [...this.entries.values()].find((e) => (e.phase === 'pending' || e.phase === 'settling') && e !== entry);
      if (oldest) {
        this.ctx.log.warn('too many pending questions; the oldest is dropped', { runId: oldest.run.runId });
        this.end(oldest, { status: 'expired' });
      }
    }
    return entry;
  }

  private announce(entry: Entry): void {
    entry.announced = true;
    this.broadcast('question.requested', this.record(entry, Date.now()));
    this.scheduleRenewal(entry);
  }

  /**
   * Give an announced question more time once its `expiresAtMs` passed and Hermes still waits on it
   * (its clarify timeout is longer than the setting, or it has none): a new `expiresAtMs`, sent as
   * `question.requested` again, which Nerve takes as the same question with a new end (it keeps the
   * draft, src/features/questions/questionModel.ts applyRequested). Otherwise Nerve would end the
   * question while Hermes still waits on it, and not take it back from a later list.
   */
  private scheduleRenewal(entry: Entry): void {
    if (entry.renewTimer) {
      clearTimeout(entry.renewTimer);
      this.timers.delete(entry.renewTimer);
    }
    entry.renewTimer = this.later(Math.max(0, entry.expiresAtMs + RENEW_AFTER_MS - Date.now()), () => {
      entry.renewTimer = null;
      void this.renewEntry(entry).catch((err) => {
        this.ctx.log.error('renewing a pending question failed', { runId: entry.run.runId, error: err });
      });
    });
  }

  private async renewEntry(entry: Entry): Promise<void> {
    if (this.closed || this.entries.get(entry.id) !== entry) return;
    if (entry.phase === 'pending') {
      await this.reconcileOnce(entry.run);
      if (this.closed || this.entries.get(entry.id) !== entry) return;
    }
    const now = Date.now();
    if (entry.expiresAtMs <= now + RENEW_AFTER_MS) entry.expiresAtMs = now + entry.waitMs;
    this.broadcast('question.requested', this.record(entry, now));
    this.scheduleRenewal(entry);
  }

  /** End a question: forget it and, when a client may have seen it, say how it ended. */
  private end(entry: Entry, outcome: Outcome): void {
    for (const timer of [entry.timer, entry.renewTimer]) {
      if (!timer) continue;
      clearTimeout(timer);
      this.timers.delete(timer);
    }
    entry.timer = null;
    entry.renewTimer = null;
    entry.wake?.();
    if (this.entries.get(entry.id) !== entry) return;
    this.entries.delete(entry.id);
    this.remember(entry.id);
    if (!entry.announced || this.closed) return;
    this.broadcast('question.resolved', outcome.status === 'answered'
      ? { id: entry.id, status: 'answered', answers: { answers: outcome.answers } }
      : { id: entry.id, status: outcome.status });
  }

  private remember(id: string): void {
    this.ended.delete(id);
    this.ended.add(id);
    if (this.ended.size > MAX_ENDED) this.ended.delete(this.ended.values().next().value as string);
  }

  private ofRun(hermesRunId: string): Entry[] {
    return [...this.entries.values()].filter((entry) => entry.run.hermesRunId === hermesRunId);
  }

  /** The QuestionRecord of a pending question. */
  private record(entry: Entry, now: number): Record<string, unknown> {
    // Hermes still waits past the time the setting gave it: its clarify timeout is longer (or it
    // was asked before a restart); a record whose end passed would show as expired, so give it more.
    // Announced questions get it before that from their renewal (scheduleRenewal)
    if (entry.expiresAtMs <= now) entry.expiresAtMs = now + entry.waitMs;
    const questions: QuestionItem[] = [entry.mapped.question];
    return {
      id: entry.id,
      questions,
      agentId: this.ctx.agentId,
      sessionKey: entry.run.sessionKey,
      runId: entry.run.runId,
      createdAtMs: entry.createdAtMs,
      expiresAtMs: entry.expiresAtMs,
      status: 'pending',
    };
  }

  private broadcast(event: string, payload: Record<string, unknown>): void {
    this.ctx.hub.broadcast(event, payload, (conn) => scopeAllows(conn.scopes, QUESTIONS_SCOPE));
  }

  private later(ms: number, fn: () => void): ReturnType<typeof setTimeout> | null {
    if (this.closed) return null;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) fn();
    }, ms);
    timer.unref();
    this.timers.add(timer);
    return timer;
  }

  private close(): void {
    this.closed = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    // A read of what Hermes took stops at its next step
    for (const entry of this.entries.values()) entry.wake?.();
    this.calls.clear();
    this.clarifySteps.clear();
    this.entries.clear();
    this.reconciling.clear();
    this.waitingReconciles.clear();
  }
}

function gone(): MethodError {
  // Nerve reads "no longer" as gone and lists again (src/features/questions/useQuestions.ts GONE_ERROR)
  return new MethodError(ErrorCodes.NOT_FOUND, 'this question is no longer pending');
}

/** QuestionResolveResult for an outcome of `question.resolve`. */
function resultOf(outcome: Outcome): Record<string, unknown> {
  return outcome.status === 'answered' ? { status: 'answered', answers: { answers: outcome.answers } } : { status: 'cancelled' };
}

/** Each running sidecar's desk, made when the group attaches. */
const desks = new WeakMap<SidecarContext, QuestionDesk>();

function deskOf(ctx: SidecarContext): QuestionDesk {
  const desk = desks.get(ctx);
  if (!desk) throw new MethodError(ErrorCodes.UNAVAILABLE, 'questions are not ready yet', { retryable: true });
  return desk;
}

const list: Handler = (_params, ctx) => deskOf(ctx).list();

const resolve: Handler = (params, ctx) => deskOf(ctx).resolve(params);

/**
 * On when clarify can happen. `auto` asks Hermes' toolsets: a definite "off" turns the group off,
 * and so does nothing else. Hermes not answering, or a list that does not name clarify, leaves it
 * on: a wrong "on" only shows an empty question list, while a wrong "off" would hide a question
 * the run waits on until Hermes gives up on it.
 */
async function enabled(ctx: SidecarContext): Promise<boolean> {
  const { mode } = ctx.settings.get(settings);
  if (mode !== 'auto') return mode === 'on';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const toolsets = await Promise.race([
      ctx.hermes.skills.toolsets(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PROBE_MS); }),
    ]);
    const availability = toolsets ? clarifyAvailability(toolsets) : 'unknown';
    if (availability === 'off') {
      ctx.log.info('Hermes does not offer clarify to API runs, so questions are off; to turn them on, set platform_toolsets.api_server to [hermes-api-server, clarify] in Hermes\' config.yaml and restart the sidecar');
      return false;
    }
    if (availability === 'unknown') ctx.log.warn('could not tell whether Hermes offers clarify to API runs; questions are on');
    return true;
  } catch (err) {
    ctx.log.warn('could not read Hermes\' toolsets; questions are on', { error: err });
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const group = defineGroup({
  name: 'questions',
  settings,
  handlers: {
    'question.list': list,
    'question.resolve': resolve,
  },
  events: ['question.requested', 'question.resolved'],
  enabled,
  attach: (ctx) => {
    const { timeoutS, reconcileMs } = ctx.settings.get(settings);
    const desk = new QuestionDesk(ctx, timeoutS, reconcileMs);
    desks.set(ctx, desk);
    const stop = desk.start();
    return () => {
      stop();
      desks.delete(ctx);
    };
  },
});
