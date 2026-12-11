/**
 * Fake Hermes usage (HS-06).
 *
 * Hermes v1.0.0 has no usage route: usage is the token and cost columns of session rows
 * (gateway/platforms/api_server.py:2438 `_session_response`). So this area adds no route; it puts
 * those columns on fake sessions (`session.extra`, which the sessions area returns on every row),
 * with rows and values copied from captures in test/fixtures (`hs-06-*.json`, captured from
 * Hermes v1.0.0 at commit 2e0157dd on 2026-12-09).
 *
 * What the captures show, and the fake keeps:
 * - every row carries `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`,
 *   `reasoning_tokens`, `estimated_cost_usd`, `actual_cost_usd`, `api_call_count`,
 *   `message_count`, `tool_call_count` (hs-06-session-get.json);
 * - a provider Hermes has no prices for reads `estimated_cost_usd: 0.0`, `actual_cost_usd: null`
 *   (every row of hs-06-sessions-list.json; the database says `cost_status: "unknown"`,
 *   hs-06-state-db-sample.json);
 * - with `include_children=true` each compression segment, fork and delegate run is its own row
 *   with its own totals and a `parent_session_id` (hs-06-sessions-list-children.json); a segment
 *   that has no calls of its own reads `estimated_cost_usd: null`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import type { FakeSession } from './store.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

/** The usage columns of a Hermes session row. */
export interface UsageColumns {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  estimated_cost_usd: number | null;
  actual_cost_usd: number | null;
  api_call_count: number;
  message_count: number;
  tool_call_count: number;
}

/** A session row as Hermes returned it in a capture. */
export type CapturedSession = Partial<UsageColumns> & {
  id: string;
  source?: string;
  model?: string | null;
  title?: string | null;
  started_at: number;
  last_active?: number | null;
  ended_at?: number | null;
  end_reason?: string | null;
  parent_session_id?: string | null;
  [field: string]: unknown;
};

/** The session rows of a captured list (or the one row of a captured get). */
export function capturedSessions(file: string): CapturedSession[] {
  const capture = JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')) as { response: { body: { data?: CapturedSession[]; session?: CapturedSession } } };
  const body = capture.response.body;
  return body.data ?? (body.session ? [body.session] : []);
}

const USAGE_FIELDS = [
  'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'estimated_cost_usd', 'actual_cost_usd',
  'api_call_count', 'message_count', 'tool_call_count',
] as const;

/** Set usage columns on a fake session; the ones not given keep what the session has. */
export function setUsage(session: FakeSession, columns: Partial<UsageColumns>): void {
  if (columns.input_tokens !== undefined) session.inputTokens = columns.input_tokens;
  if (columns.output_tokens !== undefined) session.outputTokens = columns.output_tokens;
  for (const field of USAGE_FIELDS) {
    if (columns[field] !== undefined) session.extra[field] = columns[field];
  }
}

/**
 * A fake session made from a captured row: its id, title, source, model, start and last activity,
 * lineage fields and usage columns. `overrides` change any of them (a start date a test needs).
 */
export function seedCapturedSession(fake: FakeHermes, row: CapturedSession, overrides: Partial<CapturedSession> = {}): FakeSession {
  const r = { ...row, ...overrides };
  const lastActive = r.last_active ?? r.started_at;
  const session = fake.store.createSession({ id: r.id, title: r.title ?? null, source: r.source ?? 'api_server', model: r.model ?? null, lastActive });
  session.startedAt = r.started_at;
  session.lastActive = lastActive;
  setUsage(session, r);
  if (r.input_tokens === undefined) session.inputTokens = 0;
  for (const field of ['ended_at', 'end_reason', 'parent_session_id'] as const) {
    if (r[field] !== undefined && r[field] !== null) session.extra[field] = r[field];
  }
  if (r.pinned === true) session.extra.pinned = true;
  return session;
}

export function register(fake: FakeHermes): void {
  // No route: Hermes v1.0.0 has no usage endpoint (api_server.py:1547-1590 route table)
  void fake;
}
