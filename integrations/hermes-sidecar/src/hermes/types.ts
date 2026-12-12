/**
 * Hermes Agent v1.0.0 API shapes (commit 2e0157dd930767521e3f9ed1a7f61a7b59a0576d), and guards
 * that turn an untrusted JSON body into them.
 *
 * Sources at the pin:
 * - session rows: gateway/platforms/api_server.py:2438 `_session_response` (+ :143 `_session_row`)
 * - message rows: api_server.py:2473 `_message_response`; pages: api_server_store.py:99-152
 * - run admission: api_server_runs.py:587 `_accepted_response`; status: api_server_runs.py:349 `_set_run_status`
 * - run events: api_server_runs.py:179-184 (tool.*), :1104-1250 (message.*, run.*), :263 `_run_event`
 */
import { HermesError } from './http.js';

/** Every field `_session_response` returns (api_server.py:2438), all optional: groups read what they need. */
export interface HermesSession {
  id: string;
  source?: string | null;
  user_id?: string | null;
  model?: string | null;
  title?: string | null;
  started_at?: number | null;
  ended_at?: number | null;
  end_reason?: string | null;
  last_active?: number | null;
  message_count?: number | null;
  tool_call_count?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  /** 0 when Hermes has no prices for the provider; `cost_status` is then `"unknown"`. */
  estimated_cost_usd?: number | null;
  actual_cost_usd?: number | null;
  api_call_count?: number | null;
  parent_session_id?: string | null;
  preview?: string | null;
  _lineage_root_id?: string | null;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
  has_system_prompt?: boolean;
  has_model_config?: boolean;
  is_internal_child?: boolean;
}

export interface HermesToolCall {
  id?: string;
  call_id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export interface HermesMessageRow {
  id: number;
  session_id?: string;
  role: string;
  content?: unknown;
  tool_call_id?: string | null;
  tool_calls?: HermesToolCall[] | null;
  tool_name?: string | null;
  timestamp?: number | null;
  finish_reason?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  display_kind?: string | null;
  content_truncated?: boolean;
  token_count?: number | null;
  content_bytes?: number | null;
  content_chars?: number | null;
}

export interface HermesMessagesPage {
  sessionId: string;
  rows: HermesMessageRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface HermesRunAccepted {
  runId: string;
  status: string;
  replayed: boolean;
}

export interface HermesRunStatus {
  run_id: string;
  status: string;
  session_id?: string;
  output?: string;
  error?: string;
  last_event?: string;
  /** The prompts the run waits on, as captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09. */
  pending_controls?: HermesControlPrompt[];
  /** The run's generation; an answer must name it (api_server_authority_runs.py:114 `respond_run`). */
  execution_generation?: number;
  /** The requested model (`hermes-agent` unless one was sent), not the one that served: `runtime` is empty too. */
  model?: string;
  created_at?: number;
  updated_at?: number;
  usage?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
}

/** Hermes' approval choices, in the order it sends them (captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09). */
export type HermesApprovalChoice = 'once' | 'deny' | 'session' | 'always';

/**
 * A prompt a run waits on: the `approval.request` / `clarify.request` event's fields, and an entry
 * of `pending_controls`. Answered with `request_id` = `prompt_id` and the same
 * `execution_generation` (api_server_authority_runs.py:114-123, api_server_runs.py:1407-1410).
 */
export interface HermesControlPrompt {
  kind: 'approval' | 'clarify' | string;
  prompt_id: string;
  execution_generation: number;
  /** approval: the command, and Hermes' description of why it asks. */
  command?: string;
  description?: string;
  /** approval: HermesApprovalChoice values; clarify: the offered answers (decorated, session_pending_controls.py:97-103). */
  choices?: string[];
  /** clarify */
  question?: string;
  multi_select?: boolean;
}

/** The answer to an approval or clarify answer, as captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09. */
export interface HermesControlAnswered {
  run_id: string;
  status: string;
  prompt_id: string;
}

/** One run event, as `GET /v1/runs/{id}/events` sends it; fields beyond `event` vary by kind. */
export interface HermesRunEvent {
  event: string;
  run_id?: string;
  timestamp?: number;
  seq?: number;
  [field: string]: unknown;
}

/** Terminal run event names (api_server_runs.py `_finish`: run.<status>). */
export const TERMINAL_RUN_EVENTS = new Set(['run.completed', 'run.cancelled', 'run.failed', 'run.interrupted']);

/** Terminal run statuses (gateway/platforms/api_server_run_idempotency.py TERMINAL_STATUSES). */
export const TERMINAL_RUN_STATUSES = new Set(['completed', 'cancelled', 'failed', 'interrupted']);

function protocolError(what: string): HermesError {
  return new HermesError('protocol', `Hermes sent an unexpected ${what}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asSession(value: unknown): HermesSession {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) throw protocolError('session row');
  return value as unknown as HermesSession;
}

/** `{session: {...}}` from GET/POST /api/sessions[/{id}]. */
export function asSessionEnvelope(value: unknown): HermesSession {
  if (!isRecord(value)) throw protocolError('session answer');
  return asSession(value.session);
}

export function asSessionList(value: unknown): { sessions: HermesSession[]; hasMore: boolean } {
  if (!isRecord(value) || !Array.isArray(value.data)) throw protocolError('session list');
  const sessions: HermesSession[] = [];
  for (const row of value.data) {
    if (isRecord(row) && typeof row.id === 'string' && row.id.length > 0) sessions.push(row as unknown as HermesSession);
  }
  return { sessions, hasMore: value.has_more === true };
}

export function asMessageRow(value: unknown): HermesMessageRow | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'number' || !Number.isSafeInteger(value.id) || value.id < 1) return null;
  if (typeof value.role !== 'string') return null;
  return value as unknown as HermesMessageRow;
}

export function asMessagesPage(value: unknown, requestedId: string): HermesMessagesPage {
  if (!isRecord(value) || !Array.isArray(value.data)) throw protocolError('message page');
  const rows: HermesMessageRow[] = [];
  for (const raw of value.data) {
    const row = asMessageRow(raw);
    if (row) rows.push(row);
  }
  const pagination = isRecord(value.pagination) ? value.pagination : {};
  const next = pagination.next_cursor;
  return {
    sessionId: typeof value.session_id === 'string' && value.session_id ? value.session_id : requestedId,
    rows,
    hasMore: pagination.has_more === true,
    nextCursor: typeof next === 'string' && next.length > 0 ? next : null,
  };
}

/** `{data: row}` from GET /api/sessions/{id}/messages/{message_id}. */
export function asMessageEnvelope(value: unknown): { sessionId: string | null; row: HermesMessageRow } {
  if (!isRecord(value)) throw protocolError('message answer');
  const row = asMessageRow(value.data);
  if (!row) throw protocolError('message row');
  return { sessionId: typeof value.session_id === 'string' ? value.session_id : null, row };
}

export function asRunAccepted(value: unknown): HermesRunAccepted {
  if (!isRecord(value) || typeof value.run_id !== 'string' || value.run_id.length === 0) throw protocolError('run admission');
  return {
    runId: value.run_id,
    status: typeof value.status === 'string' ? value.status : 'started',
    replayed: value.replayed === true,
  };
}

export function asRunStatus(value: unknown): HermesRunStatus {
  if (!isRecord(value) || typeof value.run_id !== 'string' || typeof value.status !== 'string') throw protocolError('run status');
  return value as unknown as HermesRunStatus;
}

export function asControlAnswered(value: unknown): HermesControlAnswered {
  if (!isRecord(value) || typeof value.run_id !== 'string' || typeof value.status !== 'string') throw protocolError('control answer');
  return { run_id: value.run_id, status: value.status, prompt_id: typeof value.prompt_id === 'string' ? value.prompt_id : '' };
}

/** A control prompt from an event or a `pending_controls` entry, or null when it is not one. */
export function asControlPrompt(value: unknown): HermesControlPrompt | null {
  if (!isRecord(value) || typeof value.prompt_id !== 'string' || !value.prompt_id) return null;
  if (typeof value.execution_generation !== 'number' || !Number.isInteger(value.execution_generation)) return null;
  return value as unknown as HermesControlPrompt;
}

/** A run event from one SSE `data` payload, or null for anything that is not one. */
export function asRunEvent(data: string): HermesRunEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.event !== 'string' || value.event.length === 0) return null;
  return value as HermesRunEvent;
}
