/**
 * Approvals: `exec.approval.list`, `exec.approval.resolve`, and the
 * `exec.approval.requested` / `exec.approval.resolved` events, on top of Hermes' run approvals.
 *
 * Hermes asks inside a run: the run stream sends `approval.request {prompt_id,
 * execution_generation, command, description, choices}` (gateway/session_pending_controls.py:18-39,
 * as captured in test/fixtures/approvals-once.sse), the run's status turns
 * `waiting_for_approval` and lists the prompt in `pending_controls`
 * (gateway/platforms/api_server_authority_runs.py:90-95), and the answer is
 * `POST /v1/runs/{id}/approval` with exactly `{request_id: prompt_id, execution_generation, choice}`
 * (api_server_authority_runs.py:114-123, through `ctx.hermes.runs.approval`).
 *
 * The sidecar keeps a registry of the prompts Hermes waits on, in the runs the sidecar started
 * (`ctx.runs.onEvent`; Hermes' API has no way to list prompts of other runs). It is persistent
 * (`ctx.state.extension('approvals')`) and rebuilt after a restart from the replayed run events and
 * from `pending_controls`. An entry leaves the registry, and every tab hears
 * `exec.approval.resolved`, as soon as Hermes is no longer waiting for it:
 * - an answer Hermes took;
 * - `approval.settled` (answered elsewhere, or the run was stopped: test/fixtures/
 *   approvals-stop-while-pending.sse);
 * - the tool that asked ends: an unanswered approval fails closed after Hermes' `approvals.timeout`
 *   (300 s by default) with `tool.completed {error: true}` and no `approval.settled` until the run
 *   ends (test/fixtures/approvals-nobody.sse);
 * - the run ends (the run manager tells listeners of every run's end, a synthesized one included),
 *   or the sidecar no longer runs it;
 * - `pending_controls` no longer lists it (checked every few seconds while a tab is connected, at
 *   startup, and when a stream skipped events);
 * - its deadline (HERMES_SIDECAR_APPROVALS_TIMEOUT_S, Hermes' `approvals.timeout`) is past.
 * An answer Hermes refuses as stale drops the entry too, with a specific error. One answer at a
 * time goes to Hermes for an entry: a second one (another tab) waits for it and gets its outcome,
 * and a settle that arrives while an answer is out waits for that answer's outcome.
 *
 * Decisions: `allow-once` is Hermes `once`, `deny` is `deny`. Nerve's `allow-always` is Hermes
 * `session` by default (allowed for the rest of that Hermes session). Hermes `always` is a durable,
 * global allow-list entry written to its config.yaml (approval/gate.py:492-503 `_persist_choice`),
 * so it is sent only when HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS=always; `off` offers allow-once and
 * deny only. A decision Hermes did not offer for a prompt is never offered to Nerve. When Allow
 * always is offered, the text Nerve shows under the command says what it does in Hermes.
 */
import { createHash } from 'node:crypto';
import type { RunRef } from '../core/runManager.js';
import { HermesError } from '../hermes/http.js';
import { TERMINAL_RUN_STATUSES, TERMINAL_RUN_EVENTS, type HermesApprovalChoice, type HermesRunEvent, type HermesRunStatus } from '../hermes/types.js';
import type { Connection } from '../protocol/connection.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { requiredString } from '../protocol/params.js';
import { scopeAllows } from '../protocol/scopes.js';
import type { ExtensionTable } from '../state/store.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

// ─── Settings ──────────────────────────────────────────────────────────────────

export type AllowAlwaysMode = 'session' | 'always' | 'off';

export const settings = defineSettings('approvals', (read) => ({
  /** What Nerve's "Allow always" sends to Hermes: `session` (default), `always`, or `off` (not offered). */
  allowAlways: read.oneOf<AllowAlwaysMode>('HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS', ['session', 'always', 'off'], 'session'),
  /** How often pending approvals are checked against Hermes' `pending_controls` while a tab is connected. */
  reconcileMs: read.integer('HERMES_SIDECAR_APPROVALS_RECONCILE_MS', { default: 15_000, min: 1_000, max: 600_000 }),
  /**
   * Hermes' `approvals.timeout` (seconds; Hermes' default is 300, hermes_cli/config_defaults.py:1621):
   * each approval's deadline in Nerve. Hermes does not send it on API runs. 0 shows no deadline.
   */
  timeoutS: read.integer('HERMES_SIDECAR_APPROVALS_TIMEOUT_S', { default: 300, min: 0, max: 31_536_000 }),
}));

// ─── Shapes ────────────────────────────────────────────────────────────────────

export type ApprovalDecision = 'allow-once' | 'allow-always' | 'deny';

const DECISIONS: readonly ApprovalDecision[] = ['allow-once', 'allow-always', 'deny'];
const HERMES_CHOICES: readonly HermesApprovalChoice[] = ['once', 'deny', 'session', 'always'];

/** A prompt Hermes waits on, as the registry keeps it (persisted; no credential in it). */
export interface PendingApproval {
  /** The id Nerve sees: derived from the Hermes run and prompt, so it is stable across restarts. */
  id: string;
  /** The run id Nerve sees (the send's idempotency key). */
  runId: string;
  hermesRunId: string;
  sessionKey: string;
  promptId: string;
  generation: number;
  command: string;
  description: string | null;
  /** What Hermes offered for this prompt, in its order. */
  choices: HermesApprovalChoice[];
  createdAtMs: number;
  /**
   * When Hermes stops waiting: its `timeout_s` when it sends one (it does not on API runs), else
   * HERMES_SIDECAR_APPROVALS_TIMEOUT_S from when it asked; null when that is 0.
   */
  expiresAtMs: number | null;
  /**
   * The tools that were running when Hermes asked (the one that asked is among them); empty when
   * that is not known (an entry found in `pending_controls` before its event).
   */
  toolCallIds: string[];
  /**
   * `createdAtMs` is when the sidecar found it in `pending_controls`, not when Hermes asked; the
   * prompt's own event, when it comes, puts Hermes' time (and the deadline from it) in its place.
   */
  timeEstimated?: boolean;
}

/** The fields of an `approval.request` event or a `pending_controls` entry the registry uses. */
export interface ApprovalPrompt {
  promptId: string;
  generation: number;
  command: string;
  description: string | null;
  choices: HermesApprovalChoice[];
  timeoutS: number | null;
}

/** Bounds: every table here is capped. */
export const LIMITS = {
  /** Pending approvals, all runs together (the oldest goes first past it). */
  maxPending: 256,
  /** Pending approvals of one run; more are ignored (they fail closed in Hermes). */
  maxPerRun: 32,
  /** Runs watched for tool calls and settled prompts; also how many ended runs are remembered. */
  maxWatchedRuns: 512,
  maxOpenToolsPerRun: 64,
  maxSettledPerRun: 128,
  /** Answers and drops remembered, so a late or second answer gets a specific error. */
  maxGone: 512,
  goneTtlMs: 30 * 60_000,
  /** Runs whose status one reconcile pass reads. */
  maxReconcilePerPass: 64,
  maxCommandChars: 64 * 1024,
  maxDescriptionChars: 4 * 1024,
  maxIdChars: 256,
  /** A local run id is a chat.send idempotency key: any text up to this long (methods/chat.ts). */
  maxRunIdChars: 512,
  /** Past its deadline an entry stays this long for Hermes' own tool error, then it goes. */
  expiryGraceMs: 5_000,
  /**
   * The `exec.approval.list` answer stays under this many bytes of JSON, far below a connection's
   * send budget (16 MiB by default, server.ts DEFAULT_POLICY): past it a socket is closed. At the
   * caps above a list of whole entries could be several times that.
   */
  maxListBytes: 4 * 1024 * 1024,
  /** A description longer than this is not repeated in the Allow always note. */
  maxQuotedDescriptionChars: 120,
} as const;

/** The command and description lengths tried, longest first, until the list answer fits. */
const LIST_CUTS = [16_384, 4_096, 1_024, 256] as const;

/** Commands up to this long reach Nerve whole; a longer one is cut, and says so. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} more characters not shown)`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A token Hermes sent (prompt id, tool call id): printable ASCII, bounded. */
function token(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= LIMITS.maxIdChars && /^[\x21-\x7e]+$/.test(value) ? value : null;
}

/** The id Nerve sees for a prompt of a run. */
export function approvalId(hermesRunId: string, promptId: string): string {
  return `hermes-${createHash('sha256').update(`${hermesRunId}\n${promptId}`).digest('hex').slice(0, 32)}`;
}

/**
 * An approval prompt from an `approval.request` event or a `pending_controls` entry; null when it
 * is not one (a clarify prompt, or a malformed one). Untrusted: every field is checked and capped.
 *
 * Choices are the ones Hermes offers (`["once", "deny"]` plus `session` and `always` unless the
 * command may not be allowed beyond once, session_pending_controls.py:23-27); without a list,
 * only `once` and `deny`, which it always offers.
 */
export function parseApprovalPrompt(raw: unknown, scrub: (text: string) => string = (text) => text): ApprovalPrompt | null {
  if (!isRecord(raw)) return null;
  if (raw.kind !== undefined && raw.kind !== 'approval') return null;
  const promptId = token(raw.prompt_id);
  const generation = raw.execution_generation;
  if (!promptId || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null;
  // Hermes redacts what looks like a secret (gateway/run.py:565 `_redact_approval_command`, by
  // pattern); the Hermes key and the sidecar token are taken out here too, whatever they look like,
  // before the text is kept or sent (`scrub`). Taken out whole first, so a cut never leaves part of one
  const description = typeof raw.description === 'string' && raw.description.trim() ? clip(scrub(raw.description.trim()), LIMITS.maxDescriptionChars) : null;
  // A consent or edit prompt may come without a command (session_pending_controls.py:28-35): its
  // description is what it asks about
  const commandText = typeof raw.command === 'string' && raw.command.trim() ? scrub(raw.command) : description ?? 'Hermes asks to go on (it gave no command text)';
  const offered = Array.isArray(raw.choices) ? raw.choices.slice(0, 16) : ['once', 'deny'];
  const choices = HERMES_CHOICES.filter((choice) => offered.includes(choice));
  const timeout = raw.timeout_s;
  return {
    promptId,
    generation,
    command: clip(commandText, LIMITS.maxCommandChars),
    description,
    choices: choices.length > 0 ? choices : ['once', 'deny'],
    timeoutS: typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 && timeout <= 7 * 86_400 ? timeout : null,
  };
}

/** The Hermes choice a Nerve decision sends, or null when this sidecar does not offer it. */
export function choiceFor(decision: ApprovalDecision, mode: AllowAlwaysMode): HermesApprovalChoice | null {
  if (decision === 'allow-once') return 'once';
  if (decision === 'deny') return 'deny';
  return mode === 'off' ? null : mode;
}

/**
 * The decisions Nerve may offer for a prompt: each one whose Hermes choice the prompt offers. Deny
 * is always listed (the published ExecApprovalPresentation requires it, and Hermes always offers it).
 */
export function allowedDecisions(choices: readonly HermesApprovalChoice[], mode: AllowAlwaysMode): ApprovalDecision[] {
  return DECISIONS.filter((decision) => {
    if (decision === 'deny') return true;
    const choice = choiceFor(decision, mode);
    return choice !== null && choices.includes(choice);
  });
}

/**
 * What Nerve shows under the command: Hermes' description of why it asks ("recursive delete"),
 * and, when Allow always is offered, what it does in Hermes. Nerve's button says "always", but
 * Hermes keeps a `session` answer for the rest of that Hermes session only (approval/gate.py:321-324,
 * in memory), while `always` writes the pattern to `command_allowlist` in its config.yaml for every
 * session (approval/gate.py:492-503). The pattern is the description: an `always` answer wrote
 * `recursive delete` there.
 */
export function warningText(description: string | null, allowed: readonly ApprovalDecision[], mode: AllowAlwaysMode): string | null {
  if (!allowed.includes('allow-always') || mode === 'off') return description;
  const quoted = description !== null && description.length <= LIMITS.maxQuotedDescriptionChars;
  const kind = quoted ? `commands of this kind ("${description}")` : 'commands of this kind';
  const note = mode === 'always'
    ? `Allow always saves ${kind} to Hermes' permanent allow-list (command_allowlist in its config.yaml): Hermes stops asking about them in every session until the entry is removed.`
    : `Allow always lets ${kind} run without asking for the rest of this Hermes session only.`;
  if (!description) return note;
  return `${description}${/[.!?]$/.test(description) ? '' : '.'} ${note}`;
}

/** An entry as `exec.approval.list` and `exec.approval.requested` carry it (Nerve: src/features/attention/execApprovals.ts). */
export function listEntry(entry: PendingApproval, agentId: string, mode: AllowAlwaysMode): Record<string, unknown> {
  const allowed = allowedDecisions(entry.choices, mode);
  const warning = warningText(entry.description, allowed, mode);
  return {
    id: entry.id,
    approvalKind: 'exec',
    createdAtMs: entry.createdAtMs,
    ...(entry.expiresAtMs !== null ? { expiresAtMs: entry.expiresAtMs } : {}),
    request: {
      command: entry.command,
      ...(warning ? { warningText: warning } : {}),
      agentId,
      sessionKey: entry.sessionKey,
      runId: entry.runId,
      allowedDecisions: allowed,
      ...(allowed.includes('allow-always') ? {} : { unavailableDecisions: ['allow-always'] }),
    },
  };
}

/**
 * The `exec.approval.list` answer: every entry, with its id and decisions, within
 * `LIMITS.maxListBytes`. While whole entries do not fit, commands and descriptions are cut shorter
 * (each cut says so); no entry is left out. `exec.approval.requested` carries one entry whole.
 */
export function listAnswer(entries: readonly PendingApproval[], agentId: string, mode: AllowAlwaysMode): Array<Record<string, unknown>> {
  let out = entries.map((entry) => listEntry(entry, agentId, mode));
  for (const cut of LIST_CUTS) {
    if (Buffer.byteLength(JSON.stringify(out)) <= LIMITS.maxListBytes) return out;
    out = entries.map((entry) => listEntry({
      ...entry,
      command: clip(entry.command, cut),
      description: entry.description === null ? null : clip(entry.description, cut),
    }, agentId, mode));
  }
  // The shortest cut: at most about 11 KiB an entry even fully escaped, so 256 entries stay under the budget
  return out;
}

/**
 * A persisted entry, checked again on load (the state file is untrusted too). The Hermes ids are
 * tokens; the local run id is whatever chat.send took as its idempotency key (methods/chat.ts: any
 * text of 1-512 characters), so a key with a space or a long one comes back too.
 */
export function parsePending(raw: unknown): PendingApproval | null {
  if (!isRecord(raw)) return null;
  const ids = ['id', 'hermesRunId', 'promptId'].map((k) => token(raw[k]));
  if (ids.some((v) => v === null)) return null;
  const runId = typeof raw.runId === 'string' && raw.runId.length > 0 && raw.runId.length <= LIMITS.maxRunIdChars ? raw.runId : null;
  if (!runId) return null;
  const sessionKey = typeof raw.sessionKey === 'string' && raw.sessionKey.length > 0 && raw.sessionKey.length <= 512 ? raw.sessionKey : null;
  const generation = raw.generation;
  const createdAtMs = raw.createdAtMs;
  if (!sessionKey || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null;
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs <= 0) return null;
  if (typeof raw.command !== 'string' || raw.command.length === 0) return null;
  const [id, hermesRunId, promptId] = ids as string[];
  if (id !== approvalId(hermesRunId, promptId)) return null;
  const choices = Array.isArray(raw.choices) ? HERMES_CHOICES.filter((c) => (raw.choices as unknown[]).includes(c)) : [];
  const toolCallIds = Array.isArray(raw.toolCallIds) ? raw.toolCallIds.map(token).filter((v): v is string => v !== null).slice(0, LIMITS.maxOpenToolsPerRun) : [];
  return {
    id,
    runId,
    hermesRunId,
    sessionKey,
    promptId,
    generation,
    command: clip(raw.command, LIMITS.maxCommandChars),
    description: typeof raw.description === 'string' && raw.description ? clip(raw.description, LIMITS.maxDescriptionChars) : null,
    choices: choices.length > 0 ? choices : ['once', 'deny'],
    createdAtMs,
    expiresAtMs: typeof raw.expiresAtMs === 'number' && Number.isFinite(raw.expiresAtMs) ? raw.expiresAtMs : null,
    toolCallIds,
    ...(raw.timeEstimated === true ? { timeEstimated: true } : {}),
  };
}

// ─── Errors ────────────────────────────────────────────────────────────────────

/** Why an approval is no longer pending, for the error a late answer gets. */
export type GoneReason = 'answered' | 'settled' | 'tool-ended' | 'run-ended' | 'stale' | 'not-pending' | 'expired' | 'evicted';

const GONE_TEXT: Record<Exclude<GoneReason, 'answered'>, string> = {
  settled: 'Hermes settled it (answered elsewhere, or its run was stopped)',
  'tool-ended': 'Hermes stopped waiting for it: the command was blocked (no answer in time) or its run was stopped',
  'run-ended': 'its Hermes run has ended',
  stale: 'Hermes refused the answer as stale: it is no longer waiting for this command',
  'not-pending': 'Hermes no longer lists it as pending',
  expired: 'its time to answer is over (Hermes approvals.timeout)',
  evicted: 'the sidecar held too many pending approvals and stopped showing this one (Hermes blocks it when its wait ends)',
};

/** OpenClaw's text for an unknown or expired approval (approval-shared `respondUnknownOrExpiredApproval`), with the reason when known. */
export function goneError(reason: GoneReason | null, decision?: ApprovalDecision): MethodError {
  if (reason === 'answered') {
    return new MethodError(ErrorCodes.INVALID_REQUEST, `approval already resolved${decision ? ` (${decision})` : ''}`);
  }
  return new MethodError(ErrorCodes.INVALID_REQUEST, reason ? `approval expired or not found: ${GONE_TEXT[reason]}` : 'approval expired or not found');
}

/** A Hermes answer that means the prompt can no longer be answered: drop it. */
function isStale(err: unknown): boolean {
  // 404 run_not_found (test/fixtures/approvals-error-unknown-run.json); every refusal of a
  // live request other than its shape is 409 (api_server_authority_runs.py:16-20): stale_generation
  // after a stop (approvals-error-after-stop.json), approval_not_pending once settled
  return err instanceof HermesError && err.kind === 'http' && (err.status === 404 || err.status === 409);
}

// ─── The registry ──────────────────────────────────────────────────────────────

interface RunWatch {
  runId: string;
  sessionKey: string;
  /** Tool calls started and not completed. */
  openTools: Set<string>;
  /** Prompts Hermes settled: never added again (a status read older than the settle). */
  settled: Set<string>;
}

interface Gone {
  reason: GoneReason;
  decision?: ApprovalDecision;
  at: number;
  /** The registry's counter when it left: a status read sent before that cannot bring it back. */
  tick: number;
}

type Outcome =
  | { kind: 'resolved'; decision: ApprovalDecision }
  | { kind: 'gone'; reason: GoneReason; decision?: ApprovalDecision }
  | { kind: 'failed'; error: unknown };

/** An answer on its way to Hermes, and the first sign that Hermes stopped waiting meanwhile. */
interface InFlight {
  outcome: Promise<Outcome>;
  stopped: { reason: GoneReason } | null;
}

/**
 * Reasons that come from Hermes itself: the prompt can never be pending again, so a status read
 * that still lists it (sent before) does not bring it back. A tool's end is an inference (the tool
 * that failed may not be the one that asked), so after it a read that lists the prompt does.
 * `expired` and `evicted` are the sidecar's own decisions not to show it, kept so it does not come
 * and go.
 */
const FINAL_REASONS: ReadonlySet<GoneReason> = new Set(['answered', 'settled', 'stale', 'not-pending', 'run-ended', 'expired', 'evicted']);

export interface RegistryOptions {
  allowAlways: AllowAlwaysMode;
  reconcileMs: number;
  /** HERMES_SIDECAR_APPROVALS_TIMEOUT_S; 0 for no deadline. */
  timeoutS: number;
  now?: () => number;
}

export class ApprovalRegistry {
  private readonly ctx: SidecarContext;
  private readonly options: RegistryOptions;
  private readonly now: () => number;
  private readonly table: ExtensionTable<PendingApproval>;
  private readonly watches = new Map<string, RunWatch>();
  /** Runs that ended: a status read that raced the end adds nothing for them. */
  private readonly ended = new Set<string>();
  private readonly gone = new Map<string, Gone>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly reconciling = new Map<string, Promise<void>>();
  /** When each active run's status was last read (on `clock`): a pass reads the least recent first. */
  private readonly readAt = new Map<string, number>();
  /** Entries whose `exec.approval.requested` went out from this process. */
  private readonly announced = new Set<string>();
  /**
   * Entries a client may know of (announced, listed to one tab, or kept from before a restart): a
   * drop is told only for these. Kept apart from `announced`, so one tab's list never stops the
   * event that tells the other tabs.
   */
  private readonly known = new Set<string>();
  /** When each entry was added, on a counter: a status read only drops entries older than itself. */
  private readonly addedAt = new Map<string, number>();
  private clock = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startup: ReturnType<typeof setTimeout> | null = null;
  private lastReconcile = 0;
  private passing = false;
  private closed = false;

  constructor(ctx: SidecarContext, options: RegistryOptions) {
    this.ctx = ctx;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.table = ctx.state.extension<PendingApproval>('approvals', {
      maxEntries: LIMITS.maxPending,
      // Scrubbed again on load: a record written before a key or token changed keeps neither
      parse: (raw) => {
        const entry = parsePending(raw);
        return entry && { ...entry, command: ctx.scrub(entry.command), description: entry.description === null ? null : ctx.scrub(entry.description) };
      },
    });
    // Entries from before a restart: a tab may still show them, so their drop is told
    for (const id of this.table.keys()) this.known.add(id);
  }

  /** Watch runs; check entries against Hermes at once (after a restart) and then every `reconcileMs`. */
  start(): () => Promise<void> {
    const offEvents = this.ctx.runs.onEvent((run, event, info) => this.onEvent(run, event, info.replayed));
    // The run manager claims resumed runs synchronously at startup, after the groups attach: a
    // timer sees them
    this.startup = setTimeout(() => {
      this.startup = null;
      this.pass(true);
    }, 0);
    this.startup.unref();
    this.timer = setInterval(() => this.pass(false), this.options.reconcileMs);
    this.timer.unref();
    return async () => {
      // Reads and answers still out end on their own (the Hermes client is closed after this): an
      // answer that lands is settled by Hermes, one that does not fails closed there
      this.closed = true;
      offEvents();
      if (this.startup) clearTimeout(this.startup);
      if (this.timer) clearInterval(this.timer);
      this.startup = null;
      this.timer = null;
      this.watches.clear();
      this.ended.clear();
      this.gone.clear();
    };
  }

  private pass(startup: boolean): void {
    this.reconcileAll(startup).catch((err) => this.ctx.log.error('approval check failed', { error: err }));
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  get size(): number {
    return this.table.size;
  }

  get(id: string): PendingApproval | null {
    return this.table.get(id);
  }

  /**
   * Pending approvals, oldest first. Entries whose run the sidecar no longer runs, and entries past
   * their deadline, are dropped first; one Hermes stopped waiting on while an answer to it is out
   * is not listed.
   */
  list(): PendingApproval[] {
    this.dropInactive();
    this.dropExpired();
    const out = this.table.entries()
      .map(([, entry]) => entry)
      .filter((entry) => !this.inFlight.get(entry.id)?.stopped)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
    for (const entry of out) this.known.add(entry.id);
    return out;
  }

  /**
   * The deadline of a prompt Hermes raised at `createdAtMs`: Hermes' own `timeout_s` when it sends
   * one, else the setting (Hermes does not send it on API runs: approvals-once.sse).
   */
  private deadline(createdAtMs: number, prompt: ApprovalPrompt): number | null {
    const seconds = prompt.timeoutS ?? (this.options.timeoutS > 0 ? this.options.timeoutS : null);
    return seconds === null ? null : createdAtMs + seconds * 1000;
  }

  /**
   * Entries past their deadline (and a grace for Hermes' own tool error, which normally ends them
   * first): Nerve no longer shows them (src/features/attention/execApprovals.ts drops an entry past
   * `expiresAtMs`), and Hermes stopped waiting when its timeout matches the setting.
   */
  private dropExpired(): void {
    const now = this.now();
    for (const [, entry] of this.table.entries()) {
      if (entry.expiresAtMs !== null && entry.expiresAtMs + LIMITS.expiryGraceMs <= now) this.drop(entry, { reason: 'expired' });
    }
  }

  /** Reconcile soon when the last pass is older than the interval (a tab came back after a quiet spell). */
  refreshIfStale(): void {
    if (this.now() - this.lastReconcile >= this.options.reconcileMs) this.pass(false);
  }

  // ─── Events ────────────────────────────────────────────────────────────────

  onEvent(run: RunRef, event: HermesRunEvent, replayed: boolean): void {
    if (this.closed) return;
    const name = event.event;
    if (TERMINAL_RUN_EVENTS.has(name)) {
      this.dropRun(run.hermesRunId, 'run-ended');
      this.endRun(run.hermesRunId);
      return;
    }
    const watch = this.watch(run);
    if (name === 'tool.started') {
      const callId = token(event.tool_call_id);
      if (callId) {
        watch.openTools.add(callId);
        while (watch.openTools.size > LIMITS.maxOpenToolsPerRun) watch.openTools.delete(watch.openTools.values().next().value as string);
      }
    } else if (name === 'tool.completed') {
      this.onToolCompleted(run, watch, token(event.tool_call_id), event.error === true, replayed);
    } else if (name === 'approval.request') {
      this.onRequest(run, watch, event, replayed);
    } else if (name === 'approval.settled') {
      const promptId = token(event.prompt_id);
      if (promptId) {
        this.noteSettled(watch, promptId);
        const entry = this.table.get(approvalId(run.hermesRunId, promptId));
        // When it is our own answer that settled it, the answer's outcome says so (see `drop`)
        if (entry) this.drop(entry, { reason: 'settled' });
      }
    } else if (name === 'replay.truncated') {
      // Events were lost from the stream's backlog (api_server_runs.py:1346-1354): ask Hermes
      this.reconcileRun(run.hermesRunId);
    }
    if (!replayed) this.announceRun(run.hermesRunId);
  }

  private watch(run: RunRef): RunWatch {
    let watch = this.watches.get(run.hermesRunId);
    if (!watch) {
      if (this.watches.size >= LIMITS.maxWatchedRuns) {
        // The oldest watch goes; its run's entries are still dropped by the sweep when it ends
        this.watches.delete(this.watches.keys().next().value as string);
      }
      watch = { runId: run.runId, sessionKey: run.sessionKey, openTools: new Set(), settled: new Set() };
      this.watches.set(run.hermesRunId, watch);
    }
    return watch;
  }

  private endRun(hermesRunId: string): void {
    this.watches.delete(hermesRunId);
    this.ended.delete(hermesRunId);
    this.ended.add(hermesRunId);
    while (this.ended.size > LIMITS.maxWatchedRuns) this.ended.delete(this.ended.values().next().value as string);
  }

  private noteSettled(watch: RunWatch, promptId: string): void {
    watch.settled.add(promptId);
    while (watch.settled.size > LIMITS.maxSettledPerRun) watch.settled.delete(watch.settled.values().next().value as string);
  }

  private onRequest(run: RunRef, watch: RunWatch, event: HermesRunEvent, replayed: boolean): void {
    const prompt = parseApprovalPrompt(event, this.ctx.scrub);
    if (!prompt) {
      this.ctx.log.warn('approval.request without a usable prompt id or generation; it fails closed in Hermes', { runId: run.runId, hermesRunId: run.hermesRunId });
      return;
    }
    if (watch.settled.has(prompt.promptId)) return;
    const id = approvalId(run.hermesRunId, prompt.promptId);
    const existing = this.table.get(id);
    if (existing) {
      // Found in `pending_controls` before its event came (the stream was behind): the tools
      // running when Hermes asked are known now, and so is when it asked
      let next = existing;
      const tools = [...watch.openTools];
      if (existing.toolCallIds.length === 0 && tools.length > 0) next = { ...next, toolCallIds: tools };
      const asked = this.eventTime(event.timestamp);
      if (existing.timeEstimated && asked !== null) {
        next = { ...next, createdAtMs: asked, expiresAtMs: this.deadline(asked, prompt), timeEstimated: false };
      }
      if (next === existing) return;
      this.table.set(id, next);
      // A tab that may show it gets the deadline counted from when Hermes asked
      const moved = next.createdAtMs !== existing.createdAtMs || next.expiresAtMs !== existing.expiresAtMs;
      if (moved && this.known.has(id) && !this.inFlight.get(id)?.stopped) this.announce(next);
      return;
    }
    const createdAtMs = this.eventTime(event.timestamp) ?? this.now();
    const added = this.add({
      id,
      runId: run.runId,
      hermesRunId: run.hermesRunId,
      sessionKey: run.sessionKey,
      promptId: prompt.promptId,
      generation: prompt.generation,
      command: prompt.command,
      description: prompt.description,
      choices: prompt.choices,
      createdAtMs,
      expiresAtMs: this.deadline(createdAtMs, prompt),
      // The prompt names no tool call (as captured): the tool that asked is one of those running
      toolCallIds: [...watch.openTools],
    });
    if (added && !replayed) this.announce(added);
  }

  private onToolCompleted(run: RunRef, watch: RunWatch, callId: string | null, error: boolean, replayed: boolean): void {
    if (callId) watch.openTools.delete(callId);
    let unclear = false;
    for (const entry of this.entriesOf(run.hermesRunId)) {
      if (callId && entry.toolCallIds.includes(callId)) {
        const rest = entry.toolCallIds.filter((id) => id !== callId);
        // The tool that asked cannot finish while Hermes waits for the answer (approval/gateway_wait.py
        // blocks the call). An unanswered approval fails closed with `tool.completed {error: true}`
        // and no `approval.settled` until the run ends (approvals-nobody.sse); a stop ends the
        // tool the same way first (approvals-stop-while-pending.sse). So when the last tool that
        // may have asked fails, Hermes is no longer waiting. This is an inference: when it is wrong, the
        // next read of `pending_controls` brings the prompt back (see FINAL_REASONS).
        if (rest.length === 0 && error) {
          this.drop(entry, { reason: 'tool-ended' });
          continue;
        }
        if (rest.length !== entry.toolCallIds.length) this.table.set(entry.id, { ...entry, toolCallIds: rest });
        // It finished without an error while the prompt still waits, or another may have asked
        unclear = true;
      } else if (error) {
        unclear = true;
      }
    }
    // Not clear whose prompt it was (several tools, or no call id): ask Hermes
    if (unclear && !replayed) this.reconcileRun(run.hermesRunId);
  }

  /** Hermes' event time in ms when it is plausible, else null. */
  private eventTime(timestamp: unknown): number | null {
    const now = this.now();
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
    const ms = Math.round(timestamp * 1000);
    return ms > now - 86_400_000 && ms <= now + 60_000 ? ms : null;
  }

  // ─── Changes ───────────────────────────────────────────────────────────────

  private entriesOf(hermesRunId: string): PendingApproval[] {
    return this.table.entries().map(([, entry]) => entry).filter((entry) => entry.hermesRunId === hermesRunId);
  }

  private add(entry: PendingApproval): PendingApproval | null {
    if (this.entriesOf(entry.hermesRunId).length >= LIMITS.maxPerRun) {
      this.ctx.log.warn('too many pending approvals in one run; this one is not shown and fails closed in Hermes', { runId: entry.runId });
      return null;
    }
    if (this.table.size >= LIMITS.maxPending) {
      // Never one whose answer is on its way: its outcome decides how it leaves
      const [oldest] = this.table.entries().map(([, e]) => e).filter((e) => !this.inFlight.has(e.id)).sort((a, b) => a.createdAtMs - b.createdAtMs);
      if (!oldest) {
        // Every one has an answer on its way: taking one out would lose it if that answer fails and
        // must be given again (the table would drop its oldest row unseen). The new one waits:
        // `pending_controls` brings it once there is room, else it fails closed in Hermes
        this.ctx.log.warn('pending approvals are full and all being answered; this one is not shown yet', { runId: entry.runId });
        return null;
      }
      this.ctx.log.warn('pending approvals are full; the oldest is no longer shown and fails closed in Hermes', { runId: oldest.runId });
      this.drop(oldest, { reason: 'evicted' });
    }
    this.gone.delete(entry.id);
    this.table.set(entry.id, entry);
    this.addedAt.set(entry.id, ++this.clock);
    this.ctx.log.info('approval requested', { runId: entry.runId, hermesRunId: entry.hermesRunId, promptId: entry.promptId, approvalId: entry.id });
    return entry;
  }

  /**
   * Take an entry out and tell the tabs, once. While an answer to it is on its way to Hermes, a
   * sign that Hermes stopped waiting (`approval.settled`, the tool's end, the run's end) is held
   * until that answer's outcome is in: Hermes publishes the settle of an answer it took before it
   * answers the POST (session_pending_controls.py:110-112), and the tabs hear of it once, with the
   * decision when Hermes took ours and without it when it did not (`settleAnswer`).
   */
  private drop(entry: PendingApproval, gone: { reason: GoneReason; decision?: ApprovalDecision }, own = false): void {
    const flight = this.inFlight.get(entry.id);
    if (flight && !own) {
      flight.stopped ??= { reason: gone.reason };
      if (FINAL_REASONS.has(gone.reason)) {
        const watch = this.watches.get(entry.hermesRunId);
        if (watch) this.noteSettled(watch, entry.promptId);
      }
      return;
    }
    // An answer's own outcome is recorded and told even when the entry is no longer held
    if (!this.table.get(entry.id) && !own) return;
    this.table.delete(entry.id);
    this.addedAt.delete(entry.id);
    this.remember(entry.id, gone);
    // Only what Hermes said (or the sidecar decided) keeps a prompt out; see FINAL_REASONS
    const watch = this.watches.get(entry.hermesRunId);
    if (watch && FINAL_REASONS.has(gone.reason)) this.noteSettled(watch, entry.promptId);
    this.ctx.log.info('approval no longer pending', { runId: entry.runId, approvalId: entry.id, reason: gone.reason, ...(gone.decision ? { decision: gone.decision } : {}) });
    this.announced.delete(entry.id);
    if (this.known.delete(entry.id)) {
      this.broadcast('exec.approval.resolved', { id: entry.id, ...(gone.decision ? { decision: gone.decision } : {}), ts: this.now() });
    }
  }

  private dropRun(hermesRunId: string, reason: GoneReason): void {
    for (const entry of this.entriesOf(hermesRunId)) this.drop(entry, { reason });
  }

  /** Entries of runs the sidecar no longer runs: Hermes cannot be waiting on them for us. */
  private dropInactive(): void {
    const active = new Set(this.ctx.runs.activeRuns().map((run) => run.hermesRunId));
    for (const [, entry] of this.table.entries()) {
      if (!active.has(entry.hermesRunId)) this.drop(entry, { reason: 'run-ended' });
    }
    for (const hermesRunId of [...this.watches.keys()]) {
      if (!active.has(hermesRunId)) this.endRun(hermesRunId);
    }
  }

  private remember(id: string, gone: { reason: GoneReason; decision?: ApprovalDecision }): void {
    const now = this.now();
    this.gone.delete(id);
    this.gone.set(id, { ...gone, at: now, tick: ++this.clock });
    for (const [key, value] of this.gone) {
      if (this.gone.size <= LIMITS.maxGone && now - value.at < LIMITS.goneTtlMs) break;
      this.gone.delete(key);
    }
  }

  private announce(entry: PendingApproval): void {
    this.announced.add(entry.id);
    this.known.add(entry.id);
    this.broadcast('exec.approval.requested', listEntry(entry, this.ctx.agentId, this.options.allowAlways));
  }

  /** Announce entries of a run that were rebuilt from a replay, once the run is live again. */
  private announceRun(hermesRunId: string): void {
    for (const entry of this.entriesOf(hermesRunId)) {
      // Not one Hermes stopped waiting on while an answer to it is out: `list` leaves it out too
      if (!this.announced.has(entry.id) && !this.inFlight.get(entry.id)?.stopped) this.announce(entry);
    }
  }

  /** Approval events go to connections that hold the approvals scope only: they carry commands. */
  private broadcast(event: string, payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.ctx.hub.broadcast(event, payload, (conn: Connection) => scopeAllows(conn.scopes, 'operator.approvals'));
  }

  // ─── Answers ───────────────────────────────────────────────────────────────

  /**
   * Answer an approval. One answer goes to Hermes at a time for an entry; a second one waits for
   * it. Resolves `{ok: true}` once Hermes took the answer (or took the same decision already, as
   * OpenClaw answers a repeat); otherwise throws a specific error.
   */
  async resolve(id: string, decision: ApprovalDecision): Promise<{ ok: true }> {
    const running = this.inFlight.get(id);
    if (running) return this.answerOf(await running.outcome, decision);
    const entry = this.table.get(id);
    if (!entry) {
      const gone = this.gone.get(id);
      if (gone?.reason === 'answered' && gone.decision === decision) return { ok: true };
      throw goneError(gone?.reason ?? null, gone?.decision);
    }
    const choice = choiceFor(decision, this.options.allowAlways);
    if (!choice || !entry.choices.includes(choice)) {
      throw invalidRequest(`${decision} is not offered for this approval; offered: ${allowedDecisions(entry.choices, this.options.allowAlways).join(', ')}`);
    }
    const flight: InFlight = { outcome: Promise.resolve({ kind: 'failed', error: null }), stopped: null };
    this.inFlight.set(id, flight);
    flight.outcome = this.send(entry, decision, choice).then((outcome) => this.settleAnswer(entry, flight, outcome));
    try {
      return this.answerOf(await flight.outcome, decision);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /**
   * The entry after an answer's outcome: gone with the decision when Hermes took it; gone for the
   * reason first seen when Hermes stopped waiting meanwhile and did not take it (the answer then
   * fails with that reason, as it is the more telling one); otherwise as `send` left it.
   */
  private settleAnswer(entry: PendingApproval, flight: InFlight, outcome: Outcome): Outcome {
    if (outcome.kind === 'resolved') {
      this.drop(entry, { reason: 'answered', decision: outcome.decision }, true);
      return outcome;
    }
    if (!flight.stopped) {
      if (outcome.kind === 'gone') this.drop(entry, { reason: outcome.reason }, true);
      return outcome;
    }
    const reason = flight.stopped.reason;
    this.drop(entry, { reason }, true);
    return { kind: 'gone', reason };
  }

  private answerOf(outcome: Outcome, decision: ApprovalDecision): { ok: true } {
    if (outcome.kind === 'resolved') {
      if (outcome.decision === decision) return { ok: true };
      throw goneError('answered', outcome.decision);
    }
    if (outcome.kind === 'gone') throw goneError(outcome.reason, outcome.decision);
    throw outcome.error;
  }

  private async send(entry: PendingApproval, decision: ApprovalDecision, choice: HermesApprovalChoice): Promise<Outcome> {
    try {
      const answer = await this.ctx.hermes.runs.approval(entry.hermesRunId, { promptId: entry.promptId, executionGeneration: entry.generation, choice });
      this.ctx.log.info('approval answered', { runId: entry.runId, approvalId: entry.id, decision, choice, status: answer.status });
      if (answer.status === 'resolved') return { kind: 'resolved', decision };
      // 200 `already_resolved`: the prompt left Hermes' table between its check and the answer
      // (session_pending_controls.py:78-81, :110-112): Hermes did not take this answer
      return { kind: 'gone', reason: 'settled' };
    } catch (err) {
      if (isStale(err)) return { kind: 'gone', reason: 'stale' };
      // Hermes unreachable, busy, or refusing the body's shape (400): it still waits, so the entry
      // stays and the answer can be given again. A lost answer that did land settles it later
      this.ctx.log.warn('approval answer failed', { runId: entry.runId, approvalId: entry.id, error: err });
      if (err instanceof HermesError) return { kind: 'failed', error: err };
      return { kind: 'failed', error: new MethodError(ErrorCodes.UNAVAILABLE, 'the answer could not be sent to Hermes; try again', { retryable: true }) };
    }
  }

  // ─── Reconcile with Hermes ─────────────────────────────────────────────────

  /**
   * Check every active run against Hermes: drop entries of runs that ended, and (while a tab is
   * connected, or at startup) read each run's `pending_controls`.
   */
  async reconcileAll(startup: boolean): Promise<void> {
    if (this.closed || this.passing) return;
    this.dropInactive();
    this.dropExpired();
    // Nobody to show it to: the next tab's list starts a pass
    if (!startup && this.ctx.hub.readyCount === 0) return;
    this.lastReconcile = this.now();
    this.passing = true;
    try {
      for (const run of this.nextToRead()) {
        if (this.closed) return;
        await this.reconcileRun(run.hermesRunId);
      }
    } finally {
      this.passing = false;
    }
  }

  /**
   * The active runs one pass reads, at most `maxReconcilePerPass`: those read least recently first
   * (never read before them all), so with more active runs than that every run is read in turn.
   */
  nextToRead(): RunRef[] {
    const active = this.ctx.runs.activeRuns();
    const ids = new Set(active.map((run) => run.hermesRunId));
    for (const id of [...this.readAt.keys()]) if (!ids.has(id)) this.readAt.delete(id);
    return active
      .map((run, order) => ({ run, order, at: this.readAt.get(run.hermesRunId) ?? -1 }))
      .sort((a, b) => a.at - b.at || a.order - b.order)
      .slice(0, LIMITS.maxReconcilePerPass)
      .map(({ run }) => run);
  }

  /** Read one run's status and make the registry match its `pending_controls`. One read per run at a time; never rejects. */
  reconcileRun(hermesRunId: string): Promise<void> {
    const running = this.reconciling.get(hermesRunId);
    if (running) return running;
    const work = this.readRun(hermesRunId)
      .catch((err) => this.ctx.log.error('approval check of a run failed', { hermesRunId, error: err }))
      .finally(() => this.reconciling.delete(hermesRunId));
    this.reconciling.set(hermesRunId, work);
    return work;
  }

  private async readRun(hermesRunId: string): Promise<void> {
    const run = this.ctx.runs.activeRuns().find((r) => r.hermesRunId === hermesRunId);
    if (!run || this.closed) return;
    const startedAt = ++this.clock;
    this.readAt.set(hermesRunId, startedAt);
    let status: HermesRunStatus;
    try {
      status = await this.ctx.hermes.runs.status(hermesRunId);
    } catch (err) {
      if (err instanceof HermesError && err.status === 404) this.dropRun(hermesRunId, 'run-ended');
      else this.ctx.log.debug('could not read a run for its approvals', { hermesRunId, error: err });
      return;
    }
    // The run ended (or the sidecar let it go) while the read was out: what it listed is over
    if (this.closed || this.ended.has(hermesRunId) || !this.ctx.runs.activeRuns().some((r) => r.hermesRunId === hermesRunId)) return;
    if (TERMINAL_RUN_STATUSES.has(status.status)) {
      this.dropRun(hermesRunId, 'run-ended');
      return;
    }
    const watch = this.watch(run);
    // `pending_controls` is Hermes' live list: reading it prunes prompts it stopped waiting on
    // (session_pending_controls.py:63-74 `snapshot`)
    const pending = new Map<string, ApprovalPrompt>();
    for (const raw of Array.isArray(status.pending_controls) ? status.pending_controls.slice(0, LIMITS.maxPerRun * 2) : []) {
      const prompt = parseApprovalPrompt(raw, this.ctx.scrub);
      if (prompt && isRecord(raw) && raw.kind === 'approval') pending.set(prompt.promptId, prompt);
    }
    for (const entry of this.entriesOf(hermesRunId)) {
      // Only an entry Hermes held before this read was sent can be judged by it
      if (!pending.has(entry.promptId) && (this.addedAt.get(entry.id) ?? 0) <= startedAt) this.drop(entry, { reason: 'not-pending' });
    }
    for (const prompt of pending.values()) {
      if (watch.settled.has(prompt.promptId)) continue;
      const id = approvalId(hermesRunId, prompt.promptId);
      const existing = this.table.get(id);
      if (existing) {
        if (!this.announced.has(id) && !this.inFlight.get(id)?.stopped) this.announce(existing);
        continue;
      }
      // It left after this read was sent (a tool's end), or left for a final reason (expired/evicted/settled): do not resurrect it
      const prev = this.gone.get(id);
      if (prev && (prev.tick > startedAt || FINAL_REASONS.has(prev.reason))) continue;
      // When Hermes asked is not known: from now, so its deadline is never earlier than Hermes'
      const createdAtMs = this.now();
      const added = this.add({
        id,
        runId: run.runId,
        hermesRunId,
        sessionKey: run.sessionKey,
        promptId: prompt.promptId,
        generation: prompt.generation,
        command: prompt.command,
        description: prompt.description,
        choices: prompt.choices,
        createdAtMs,
        expiresAtMs: this.deadline(createdAtMs, prompt),
        // Which tool asked is not known yet (its event may still come): a tool's end only starts a
        // read then, and never drops it on a guess
        toolCallIds: [],
        timeEstimated: true,
      });
      if (added) this.announce(added);
    }
  }
}

// ─── Methods ───────────────────────────────────────────────────────────────────

const registries = new WeakMap<SidecarContext, ApprovalRegistry>();

function registryOf(ctx: SidecarContext): ApprovalRegistry {
  const registry = registries.get(ctx);
  if (!registry) throw new MethodError(ErrorCodes.UNAVAILABLE, 'approvals are not running', { retryable: true });
  return registry;
}

/** The registry of a running sidecar (tests). */
export function approvalRegistry(ctx: SidecarContext): ApprovalRegistry | null {
  return registries.get(ctx) ?? null;
}

const list: Handler = (_params, ctx, call) => {
  const registry = registryOf(ctx);
  const mode = ctx.settings.get(settings).allowAlways;
  const entries = listAnswer(registry.list(), ctx.agentId, mode);
  call.afterResponse(() => registry.refreshIfStale());
  return entries;
};

/** ExecApprovalResolveParams is a closed object; `reviewer` is accepted and not used (Hermes has no field for it). */
const RESOLVE_KEYS = new Set(['id', 'decision', 'reviewer', 'grantExpiresInDays']);

const resolve: Handler = async (params, ctx) => {
  for (const key of Object.keys(params)) {
    if (!RESOLVE_KEYS.has(key)) throw invalidRequest(`unexpected property ${key.slice(0, 64)}`);
  }
  const id = requiredString(params, 'id', { maxLength: LIMITS.maxIdChars });
  const decision = params.decision;
  if (typeof decision !== 'string' || !(DECISIONS as readonly string[]).includes(decision)) throw invalidRequest('invalid decision');
  if (params.reviewer !== undefined && !isRecord(params.reviewer)) throw invalidRequest('reviewer must be an object');
  // An expiring grant cannot be honoured: Hermes' allow-list has no expiry
  if (params.grantExpiresInDays !== undefined) throw invalidRequest('grantExpiresInDays is not supported: Hermes approvals do not expire');
  return registryOf(ctx).resolve(id, decision as ApprovalDecision);
};

export const group = defineGroup({
  name: 'approvals',
  settings,
  handlers: {
    'exec.approval.list': list,
    'exec.approval.resolve': resolve,
  },
  events: ['exec.approval.requested', 'exec.approval.resolved'],
  attach(ctx) {
    const { allowAlways, reconcileMs, timeoutS } = ctx.settings.get(settings);
    const registry = new ApprovalRegistry(ctx, { allowAlways, reconcileMs, timeoutS });
    registries.set(ctx, registry);
    const stop = registry.start();
    return async () => {
      await stop();
      registries.delete(ctx);
    };
  },
});
