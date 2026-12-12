/**
 * Hermes usage: what a session row says about token use and cost, read from untrusted JSON.
 *
 * Hermes v1.0.0's API server has no usage route (its route table, gateway/platforms/api_server.py:1547-1590,
 * lists none). Usage lives in the columns of every session row, `_session_response`
 * (api_server.py:2438-2445), read through `sessions.list` / `sessions.get`:
 *
 * - `input_tokens`: prompt tokens NOT read from or written to the cache; `cache_read_tokens` and
 *   `cache_write_tokens` are the cached part (agent/usage_pricing.py:728-735 subtracts them out of a
 *   Chat Completions or Responses prompt total). A prompt is input + cache read + cache write, and
 *   a call's total is prompt + output (usage_pricing.py:80-86), the same split OpenClaw reports.
 * - `output_tokens`: completion tokens; `reasoning_tokens` is the part of them the model spent
 *   thinking (usage_pricing.py:737-743), not more tokens on top.
 * - `api_call_count`: model calls of the main loop; `message_count`, `tool_call_count`: rows.
 * - `estimated_cost_usd`: the sum of each call's price where Hermes knows one. A call it has no
 *   price for adds nothing (usage_pricing.py:797-798 `_unknown_cost` has no amount; the column adds
 *   None as 0, persistence/sqlite/conversation/_store/usage.py:23), so an unpriced session reads
 *   0.0. Hermes marks it `cost_status: "unknown"`, but the API does not return that column (it is
 *   not among `_session_response`'s keys). Captured from Hermes v1.0.0 at commit 2e0157dd on
 *   2026-12-09: 0.0 on every row of test/fixtures/usage-sessions-list.json, and `cost_status:
 *   "unknown"` on the stored row in test/fixtures/usage-state-db-sample.json. A route included in a
 *   subscription also stores 0.0
 *   (usage_pricing.py:811-815, status "included"), and cannot be told apart from it either.
 * - `actual_cost_usd`: a cost the provider reported afterwards, when there is one (else null).
 *
 * The columns count the main loop only. Auxiliary calls (title generation, compression, smart
 * approvals, vision, background review) go to Hermes' `session_model_usage` table without touching
 * the session row (_store/usage.py:238-247 `record_auxiliary_usage`), which the API does not
 * expose: their tokens are not in any number here.
 *
 * Messages carry no token counts: every row has `token_count: null`
 * (test/fixtures/usage-messages.json).
 */
import type { HermesTransport } from './http.js';
import type { HermesSession } from './types.js';

/** No further Hermes call: usage is read from session rows through the sessions API. */
export type UsageApi = Record<string, never>;

export function createUsageApi(transport: HermesTransport): UsageApi {
  void transport;
  return {};
}

/** The usage of one session row, every number checked (a missing or bad one is 0). */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** input + output + cacheRead + cacheWrite (usage_pricing.py:80-86). */
  totalTokens: number;
  apiCalls: number;
  messages: number;
  toolCalls: number;
  /** Dollars, or null when Hermes holds no price for the tokens this session used (unknown, not zero). */
  cost: number | null;
}

/** Larger than any real counter, so a corrupt one cannot overflow the sums (2^53 / 1024). */
const MAX_COUNTER = 2 ** 43;
/** A dollar figure past this is not a session's spend. */
const MAX_COST_USD = 1e9;

function counter(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), MAX_COUNTER) : 0;
}

function dollars(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, MAX_COST_USD) : null;
}

/**
 * What a session row says about usage.
 *
 * Cost: the estimate when it is above zero (it already holds what a provider reported per call:
 * usage_pricing.py:801-807 takes a provider's own figure first, and agent/turn_usage.py:305-322
 * adds each call's amount); else the actual cost when one was reported; else, for a session
 * that made model calls, null: Hermes has no price for them, and its 0.0 means unknown. A session
 * with no usage at all costs 0.
 */
export function readSessionUsage(session: Readonly<HermesSession>): SessionUsage {
  const input = counter(session.input_tokens);
  const output = counter(session.output_tokens);
  const cacheRead = counter(session.cache_read_tokens);
  const cacheWrite = counter(session.cache_write_tokens);
  const totalTokens = input + output + cacheRead + cacheWrite;
  const apiCalls = counter(session.api_call_count);
  const estimated = dollars(session.estimated_cost_usd);
  const actual = dollars(session.actual_cost_usd);
  let cost: number | null;
  if (estimated !== null && estimated > 0) cost = estimated;
  else if (actual !== null && actual > 0) cost = actual;
  else cost = totalTokens > 0 || apiCalls > 0 ? null : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning: counter(session.reasoning_tokens),
    totalTokens,
    apiCalls,
    messages: counter(session.message_count),
    toolCalls: counter(session.tool_call_count),
    cost,
  };
}

/** Whether a row shows any use of a model. */
export function hasUsage(usage: SessionUsage): boolean {
  return usage.totalTokens > 0 || usage.apiCalls > 0 || (usage.cost ?? 0) > 0;
}

/** An epoch-seconds column (`started_at`, `last_active`) as ms, or null. */
export function epochMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e11 ? Math.round(value * 1000) : null;
}
