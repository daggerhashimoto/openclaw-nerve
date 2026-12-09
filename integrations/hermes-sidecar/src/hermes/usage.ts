/**
 * Hermes usage API: seam for HS-06 (usage).
 *
 * Session rows already carry token and cost columns (`input_tokens`, `output_tokens`,
 * `estimated_cost_usd`, `actual_cost_usd`; gateway/platforms/api_server.py:2438), read through
 * `sessions.list` / `sessions.get`. HS-06 adds any further usage call here (types too) and exports
 * it on UsageApi. Cost from OpenCode Go comes back as 0 with `cost_status: "unknown"`
 * (captures INDEX "Surprises" 41): report it as unknown.
 */
import type { HermesTransport } from './http.js';

export type UsageApi = Record<string, never>;

export function createUsageApi(transport: HermesTransport): UsageApi {
  void transport; // the API this area's card adds will use it
  return {};
}
