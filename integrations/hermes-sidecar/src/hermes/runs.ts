/**
 * Hermes runs API (gateway/platforms/api_server_runs.py:323-331 routes).
 *
 * - start: POST /v1/runs with `input`, `session_id` and an `Idempotency-Key` header (:805
 *   `_handle_runs`; 202 `{run_id, status, replayed}`; the same key and body replays the admitted
 *   run, a different body is 409 `idempotency_key_conflict`, a full server is 429)
 * - events: GET /v1/runs/{id}/events, an SSE stream that replays from `Last-Event-ID`
 *   (:1294 `_handle_run_events`; up to 1000 events are retained, :203 `_RunStream`)
 * - status: GET /v1/runs/{id} (:1287)
 * - stop: POST /v1/runs/{id}/stop (:1546; `{status: "stopping"}` or the terminal status)
 *
 * - approval / clarify: POST /v1/runs/{id}/approval and /clarify, whose body is exactly
 *   `{request_id, execution_generation, choice}` / `{request_id, execution_generation, answer}`
 *   (api_server_authority_runs.py:114 `respond_run`; any other key set is 400 `invalid_params`, an
 *   old generation 409 `stale_generation`, an answered or unknown prompt 409
 *   `approval_not_pending`, also for clarify). HS-04 and HS-05 use these; they add nothing here.
 */
import type { HermesTransport } from './http.js';
import { HermesError } from './http.js';
import { SseParser } from './sse.js';
import {
  asControlAnswered,
  asRunAccepted,
  asRunEvent,
  asRunStatus,
  type HermesApprovalChoice,
  type HermesControlAnswered,
  type HermesRunAccepted,
  type HermesRunEvent,
  type HermesRunStatus,
} from './types.js';

/** A run's event stream; iterate it for events, `close()` to stop reading. */
export interface RunEventStream extends AsyncIterable<HermesRunEvent> {
  close(): void;
}

export interface RunsApi {
  /**
   * `model`/`provider` pin the run's model: `/v1/runs` ignores a session's stored model lock and
   * routes only on the body (api_server_runs.py:843-846; the lock is applied only by session
   * chat, api_server.py:2803).
   */
  start(options: { input: string; sessionId?: string; idempotencyKey: string; model?: string; provider?: string; modelOptions?: Record<string, unknown> }): Promise<HermesRunAccepted>;
  /** Events after `lastSeq` (all retained ones when it is undefined). */
  events(runId: string, options?: { lastSeq?: number; idleTimeoutMs?: number }): Promise<RunEventStream>;
  status(runId: string): Promise<HermesRunStatus>;
  stop(runId: string): Promise<HermesRunStatus | { run_id: string; status: string }>;
  /** Answer an approval prompt (`prompt_id` and `execution_generation` from the event or `pending_controls`). */
  approval(runId: string, answer: { promptId: string; executionGeneration: number; choice: HermesApprovalChoice }): Promise<HermesControlAnswered>;
  /** Answer a clarify prompt; an empty answer skips the question (session_pending_controls.py:97-103). */
  clarify(runId: string, answer: { promptId: string; executionGeneration: number; answer: string }): Promise<HermesControlAnswered>;
}

/** How long a run stream may stay silent before it counts as dropped (Hermes keeps it alive every 10 s). */
export const RUN_STREAM_IDLE_MS = 45_000;

/** A key Hermes takes as Idempotency-Key: 1-255 visible ASCII characters (api_server_runs.py:824). */
export function hermesIdempotencyKey(key: string, digest: (value: string) => string): string {
  return /^[\x21-\x7e]{1,255}$/.test(key) ? key : `nerve-${digest(key)}`;
}

export function createRunsApi(transport: HermesTransport): RunsApi {
  return {
    async start({ input, sessionId, idempotencyKey, model, provider, modelOptions }) {
      const res = await transport.request({
        method: 'POST',
        path: ['v1', 'runs'],
        headers: { 'Idempotency-Key': idempotencyKey },
        // Without a session id the run gets a session named after its run id (api_server_runs.py:878)
        // `model_options` carries a reasoning effort for this run (api_server_request_options.py:13-34, :72-74)
        body: { input, ...(sessionId ? { session_id: sessionId } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}), ...(modelOptions ? { model_options: modelOptions } : {}) },
      });
      return asRunAccepted(res.body);
    },

    async events(runId, options = {}) {
      const headers: Record<string, string> = {};
      if (options.lastSeq !== undefined && options.lastSeq >= 0) headers['Last-Event-ID'] = String(options.lastSeq);
      const stream = await transport.stream({
        method: 'GET',
        path: ['v1', 'runs', runId, 'events'],
        headers,
        idleTimeoutMs: options.idleTimeoutMs ?? RUN_STREAM_IDLE_MS,
      });
      const parser = new SseParser();
      return {
        close: () => stream.close(),
        async *[Symbol.asyncIterator]() {
          try {
            for await (const text of stream) {
              for (const message of parser.push(text)) {
                const event = asRunEvent(message.data);
                if (!event) continue;
                if (typeof event.seq !== 'number' && message.id !== null && /^\d+$/.test(message.id)) {
                  event.seq = Number(message.id);
                }
                yield event;
              }
            }
            parser.end();
          } catch (err) {
            if (err instanceof HermesError) throw err;
            throw new HermesError('protocol', `Hermes run stream could not be read: ${(err as Error).message}`);
          } finally {
            stream.close();
          }
        },
      };
    },

    async status(runId) {
      const res = await transport.request({ method: 'GET', path: ['v1', 'runs', runId] });
      return asRunStatus(res.body);
    },

    async stop(runId) {
      const res = await transport.request({ method: 'POST', path: ['v1', 'runs', runId, 'stop'], body: {} });
      return asRunStatus(res.body);
    },

    async approval(runId, { promptId, executionGeneration, choice }) {
      const res = await transport.request({
        method: 'POST',
        path: ['v1', 'runs', runId, 'approval'],
        body: { request_id: promptId, execution_generation: executionGeneration, choice },
      });
      return asControlAnswered(res.body);
    },

    async clarify(runId, { promptId, executionGeneration, answer }) {
      const res = await transport.request({
        method: 'POST',
        path: ['v1', 'runs', runId, 'clarify'],
        body: { request_id: promptId, execution_generation: executionGeneration, answer },
      });
      return asControlAnswered(res.body);
    },
  };
}
