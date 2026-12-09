/**
 * Hermes health and capabilities (gateway/platforms/api_server.py:2268 `/health`, :49-83
 * `/v1/capabilities`). `/health` needs no key and answers `{status, platform, version}`.
 *
 * HS-09 adds the startup version check against the pinned Hermes release here.
 */
import type { HermesTransport } from './http.js';

export interface HermesHealth {
  ok: boolean;
  version: string | null;
}

export interface CapabilitiesApi {
  health(options?: { timeoutMs?: number }): Promise<HermesHealth>;
  capabilities(): Promise<Record<string, unknown>>;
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
  };
}
