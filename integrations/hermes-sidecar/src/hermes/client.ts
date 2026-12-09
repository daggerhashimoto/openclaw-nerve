/**
 * The Hermes client: one typed API per area over a shared transport.
 */
import { createCapabilitiesApi, type CapabilitiesApi } from './capabilities.js';
import { createHttpTransport, type HermesTransport, type TransportOptions } from './http.js';
import { createJobsApi, type JobsApi } from './jobs.js';
import { createModelsApi, type ModelsApi } from './models.js';
import { createRunsApi, type RunsApi } from './runs.js';
import { createSessionsApi, type SessionsApi } from './sessions.js';
import { createSkillsApi, type SkillsApi } from './skills.js';
import { createUsageApi, type UsageApi } from './usage.js';

export interface HermesClient {
  sessions: SessionsApi;
  runs: RunsApi;
  capabilities: CapabilitiesApi;
  jobs: JobsApi;
  models: ModelsApi;
  skills: SkillsApi;
  usage: UsageApi;
  close(): void;
}

export function createHermesClientFromTransport(transport: HermesTransport): HermesClient {
  return {
    sessions: createSessionsApi(transport),
    runs: createRunsApi(transport),
    capabilities: createCapabilitiesApi(transport),
    jobs: createJobsApi(transport),
    models: createModelsApi(transport),
    skills: createSkillsApi(transport),
    usage: createUsageApi(transport),
    close: () => transport.close(),
  };
}

export function createHermesClient(options: TransportOptions): HermesClient {
  return createHermesClientFromTransport(createHttpTransport(options));
}
