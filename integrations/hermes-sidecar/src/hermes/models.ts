/**
 * Hermes models API (HS-02), and the throwaway sessions the `agent` method runs on.
 *
 * - options: GET /api/model/options?include_unconfigured=false (gateway/platforms/api_server.py:2335
 *   `_handle_model_options`). The body is `{providers, model, provider}`
 *   (hermes_cli/inventory.py:154 `build_models_payload`): one row per provider with its `slug`,
 *   display `name`, `is_current`, `authenticated` and the model ids it serves (`models`), and at the
 *   top level the configured default model and provider (config.yaml `model.default` and
 *   `model.provider`, inventory.py:41 `load_picker_context`). `include_unconfigured=false` leaves
 *   out the empty setup rows of providers that have no credentials (inventory.py:126); a row
 *   Hermes cannot run is `authenticated: false` either way (inventory.py:848
 *   `_apply_picker_hints`). Capture: test/fixtures/hs-02-models-options.json.
 *
 *   `GET /v1/models` (api_server.py:2318) is not used: it lists only the virtual model
 *   `hermes-agent` and `model_routes` aliases, which are not `<provider>/<model>` references.
 *
 * - throwaway.create / throwaway.hide: POST /api/sessions with an explicit `id` (api_server.py:2572
 *   `_handle_create_session`; 201 `{session}`, capture test/fixtures/hs-02-sessions-create.json),
 *   then PATCH /api/sessions/{id} `{hidden: true}` (api_server.py:2633 `_handle_patch_session`;
 *   capture test/fixtures/hs-02-sessions-patch-hidden.json). The `agent` method runs each one-shot
 *   model run in such a session so that it never shows up in a session list: Hermes' list leaves
 *   hidden sessions out (persistence/sqlite/conversation/_store/sessions.py:1340 in
 *   `list_sessions_rich`), and a run does not unhide them (only a pin does, :1049
 *   `set_session_pinned`). The id is the sidecar's own, chosen before the
 *   session exists, so a session left by a crash is found again from the sidecar's state. These
 *   two calls live here, in HS-02's area file, because the shared sessions API creates without an
 *   id and has no patch; HS-01 adds a general patch to hermes/sessions.ts.
 *
 * - throwaway.transcript: GET /api/sessions/{id}/messages?order=latest (api_server_store.py:98),
 *   read strictly so the `agent` method can tell a whole transcript from one with rows it could not
 *   read (it checks that a one-shot run used no tool).
 *
 * Everything Hermes sends is untrusted: counts and string lengths are capped here, and the caller
 * checks every model id before it becomes a model reference.
 */
import type { HermesTransport } from './http.js';
import { HermesError } from './http.js';
import { asMessageRow, asSessionEnvelope, type HermesMessageRow } from './types.js';

/** One provider row of `/api/model/options`, as far as the sidecar reads it. */
export interface HermesProviderRow {
  slug: string;
  /** Hermes' display name for the provider (`OpenCode Go`); null when it sent none. */
  name: string | null;
  isCurrent: boolean;
  /** Only `true` counts: Hermes has credentials for the provider and can run its models. */
  authenticated: boolean;
  models: string[];
}

export interface HermesModelOptions {
  providers: HermesProviderRow[];
  /** The configured default provider and model (config.yaml); null when unset. */
  provider: string | null;
  model: string | null;
}

/** Rows and model ids read from one answer; the rest is dropped. */
export const MAX_PROVIDER_ROWS = 200;
export const MAX_MODELS_PER_PROVIDER = 2_000;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function shortString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 && text.length <= max && !/\p{Cc}/u.test(text) ? text : null;
}

/** The `/api/model/options` body, bounded; throws a protocol error for anything that is not one. */
export function asModelOptions(value: unknown): HermesModelOptions {
  if (!isRecord(value) || !Array.isArray(value.providers)) {
    throw new HermesError('protocol', 'Hermes sent an unexpected model options answer');
  }
  const providers: HermesProviderRow[] = [];
  for (const raw of value.providers.slice(0, MAX_PROVIDER_ROWS)) {
    if (!isRecord(raw)) continue;
    const slug = shortString(raw.slug, MAX_ID_LENGTH);
    if (!slug) continue;
    const models: string[] = [];
    if (Array.isArray(raw.models)) {
      for (const id of raw.models.slice(0, MAX_MODELS_PER_PROVIDER)) {
        const model = shortString(id, MAX_ID_LENGTH);
        if (model) models.push(model);
      }
    }
    providers.push({
      slug,
      name: shortString(raw.name, MAX_NAME_LENGTH),
      isCurrent: raw.is_current === true,
      authenticated: raw.authenticated === true,
      models,
    });
  }
  return {
    providers,
    provider: shortString(value.provider, MAX_ID_LENGTH),
    model: shortString(value.model, MAX_ID_LENGTH),
  };
}

/** A throwaway transcript, read strictly: `complete` is false when any row or the pagination could not be read. */
export interface ThrowawayTranscript {
  rows: HermesMessageRow[];
  hasMore: boolean;
  complete: boolean;
}

/**
 * The newest rows of a messages page (api_server_store.py:98, test/fixtures/messages-default.json),
 * strictly: the shared reader drops a row it cannot take, which here could hide a tool call.
 */
export function asThrowawayTranscript(value: unknown): ThrowawayTranscript {
  if (!isRecord(value) || !Array.isArray(value.data)) throw new HermesError('protocol', 'Hermes sent an unexpected message page');
  const rows: HermesMessageRow[] = [];
  let complete = true;
  for (const raw of value.data) {
    const row = asMessageRow(raw);
    if (row) rows.push(row);
    else complete = false;
  }
  const pagination = value.pagination;
  if (!isRecord(pagination) || typeof pagination.has_more !== 'boolean') complete = false;
  return { rows, hasMore: isRecord(pagination) && pagination.has_more === true, complete };
}

/** The throwaway sessions of the `agent` method (see the module comment). */
export interface ThrowawaySessionsApi {
  /** Create a session under `sessionId`; Hermes answers 409 for an id that exists or was deleted. */
  create(sessionId: string, title: string): Promise<void>;
  /** Hide it from Hermes' session list. */
  hide(sessionId: string): Promise<void>;
  /** Its newest `limit` rows, read strictly (see `asThrowawayTranscript`). */
  transcript(sessionId: string, limit: number): Promise<ThrowawayTranscript>;
}

export interface ModelsApi {
  /** The providers Hermes can run and their models, and the configured default. */
  options(): Promise<HermesModelOptions>;
  throwaway: ThrowawaySessionsApi;
}

export function createModelsApi(transport: HermesTransport): ModelsApi {
  return {
    async options() {
      const res = await transport.request({
        method: 'GET',
        path: ['api', 'model', 'options'],
        query: { include_unconfigured: 'false' },
      });
      return asModelOptions(res.body);
    },

    throwaway: {
      async create(sessionId, title) {
        const res = await transport.request({ method: 'POST', path: ['api', 'sessions'], body: { id: sessionId, title } });
        const session = asSessionEnvelope(res.body);
        if (session.id !== sessionId) throw new HermesError('protocol', 'Hermes created the session under another id');
      },

      async hide(sessionId) {
        const res = await transport.request({ method: 'PATCH', path: ['api', 'sessions', sessionId], body: { hidden: true } });
        const session = asSessionEnvelope(res.body);
        if (session.hidden !== true) throw new HermesError('protocol', 'Hermes did not hide the session');
      },

      async transcript(sessionId, limit) {
        const res = await transport.request({
          method: 'GET',
          path: ['api', 'sessions', sessionId, 'messages'],
          query: { limit: Math.min(Math.max(limit, 1), 500), order: 'latest' },
        });
        return asThrowawayTranscript(res.body);
      },
    },
  };
}
