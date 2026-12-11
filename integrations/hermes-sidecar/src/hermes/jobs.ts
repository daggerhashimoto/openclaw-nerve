/**
 * Hermes jobs API: seam for HS-03 (crons).
 *
 * HS-03 fills this with typed calls to `/api/jobs` CRUD plus pause, resume and run
 * (gateway/platforms/api_server.py:1577-1584, handlers from :3292) and exports them on JobsApi.
 * Nothing calls it before then.
 */
import type { HermesTransport } from './http.js';

export type JobsApi = Record<string, never>;

export function createJobsApi(transport: HermesTransport): JobsApi {
  void transport; // the API this area's card adds will use it
  return {};
}
