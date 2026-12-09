/**
 * Hermes models API: seam for HS-02 (roster, models, status).
 *
 * HS-02 fills this with typed calls to `GET /v1/models` and `GET /api/model/options`
 * (gateway/platforms/api_server.py:2318, :2335) and exports them on ModelsApi.
 */
import type { HermesTransport } from './http.js';

export type ModelsApi = Record<string, never>;

export function createModelsApi(_transport: HermesTransport): ModelsApi {
  return {};
}
