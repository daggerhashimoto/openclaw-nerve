/**
 * Hermes health and capabilities (gateway/platforms/api_server.py:2268 `/health`, :49-83
 * `/v1/capabilities`). `/health` needs no key and answers `{status, platform, version}`, where
 * `version` is Hermes' base version: `X.Y.Z` from its install stamp or nearest release tag, or
 * `unknown` (api_server.py:164 `_hermes_version`, hermes_cli/version_info.py:305-325).
 *
 * `GET /health/detailed` (:2273, needs the key) reports readiness checks, gateway state and API
 * server metrics (test/fixtures/health-detailed.json): `status` and the startup probes read it.
 *
 * `probeRoute` asks Hermes one question whose answer at the tested version is known from a capture
 * (an unknown run id, a body without input), and says whether the route answered as tested. The
 * capabilities document is not used for this: it says `jobs_admin: false` while `/api/jobs` works,
 * and leaves out `/v1/runs/{id}/clarify` and `/api/sessions/{id}/messages/{message_id}`
 * (test/fixtures/capabilities.json).
 */
import { HermesError, type HermesTransport, type HttpMethod } from './http.js';

export interface HermesHealth {
  ok: boolean;
  version: string | null;
}

/**
 * How a route answered a probe:
 * - `ok`: as it did at the tested version;
 * - `missing`: Hermes has no such route (its router's 404, a 404 without the handler's own code, or 405);
 * - `changed`: the route answers, but not as it did at the tested version;
 * - `unauthorized`: Hermes refused the key (401 or 403), so the route could not be checked;
 * - `unreachable`: no answer, or an answer that says try later (429, 5xx).
 */
export type RouteVerdict = 'ok' | 'missing' | 'changed' | 'unauthorized' | 'unreachable';

/** One probe: a request with no side effect, and the answer Hermes v1.0.0 gives it. */
export interface RouteProbeRequest {
  method: HttpMethod;
  /** Path segments, as the client's other calls build them. */
  path: readonly string[];
  query?: Readonly<Record<string, string | number | boolean>>;
  body?: unknown;
  /** The status, and for an error the `error.code` of Hermes' envelope (null: none), it answered with. */
  expect: { status: number; code?: string | null };
}

export interface RouteProbeResult {
  verdict: RouteVerdict;
  status: number | null;
  code: string | null;
}

export interface CapabilitiesApi {
  health(options?: { timeoutMs?: number }): Promise<HermesHealth>;
  capabilities(): Promise<Record<string, unknown>>;
  /** The detailed health document, as Hermes sends it (an object). */
  healthDetailed(): Promise<Record<string, unknown>>;
  /** Ask one probe question; never rejects. */
  probeRoute(probe: RouteProbeRequest, options?: { timeoutMs?: number }): Promise<RouteProbeResult>;
}

/**
 * The verdict for one answer to a probe. Pure, so the table of cases is tested on its own.
 *
 * An unknown path gets aiohttp's own plain-text `404: Not Found` (test/fixtures/conformance-unknown-route.json),
 * which carries no Hermes error code, and a path served for other methods gets 405; a route that is
 * there answers an unknown id with its own code (`run_not_found`, `session_not_found`). So a 404
 * without a code, or a 405, is "missing", and a 404 with another code is "changed".
 */
export function classifyProbeAnswer(expect: RouteProbeRequest['expect'], answer: { status: number | null; code: string | null; failed: 'network' | 'timeout' | 'other' | null }): RouteVerdict {
  if (answer.failed === 'network' || answer.failed === 'timeout') return 'unreachable';
  if (answer.failed === 'other' || answer.status === null) return 'changed';
  const { status, code } = answer;
  const wantCode = expect.code === undefined ? code : expect.code;
  if (status === expect.status && code === wantCode) return 'ok';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 429 || status >= 500) return 'unreachable';
  if (status === 405 || (status === 404 && code === null)) return 'missing';
  return 'changed';
}

export function createCapabilitiesApi(transport: HermesTransport): CapabilitiesApi {
  return {
    async health(options = {}) {
      const res = await transport.request({ method: 'GET', path: ['health'], timeoutMs: options.timeoutMs ?? 3_000 });
      const body = res.body as { status?: unknown; version?: unknown } | null;
      return {
        ok: body?.status === 'ok',
        version: typeof body?.version === 'string' ? body.version.slice(0, 64) : null,
      };
    },

    async capabilities() {
      const res = await transport.request({ method: 'GET', path: ['v1', 'capabilities'] });
      return res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : {};
    },

    async healthDetailed() {
      const res = await transport.request({ method: 'GET', path: ['health', 'detailed'], timeoutMs: 5_000 });
      return res.body && typeof res.body === 'object' && !Array.isArray(res.body) ? res.body as Record<string, unknown> : {};
    },

    async probeRoute(probe, options = {}) {
      try {
        const res = await transport.request({
          method: probe.method,
          path: probe.path,
          ...(probe.query ? { query: probe.query } : {}),
          ...(probe.body !== undefined ? { body: probe.body } : {}),
          timeoutMs: options.timeoutMs ?? 5_000,
        });
        return { verdict: classifyProbeAnswer(probe.expect, { status: res.status, code: null, failed: null }), status: res.status, code: null };
      } catch (err) {
        if (!(err instanceof HermesError)) return { verdict: 'changed', status: null, code: null };
        const failed = err.kind === 'network' || err.kind === 'timeout' ? err.kind : err.kind === 'http' ? null : 'other';
        const answer = { status: err.status, code: err.code, failed } as const;
        return { verdict: classifyProbeAnswer(probe.expect, answer), status: err.status, code: err.code };
      }
    },
  };
}
