/**
 * Startup checks and health details: seam for HS-09 (conformance and drift guard).
 *
 * HS-09 fills this file: a startup check that warns when Hermes reports a version the sidecar was
 * not tested against, and probes of the routes the sidecar relies on (the capabilities document
 * is not reliable for that: it says `jobs_admin: false` while `/api/jobs` works, and leaves out
 * `/v1/runs/{id}/clarify`). The server calls:
 *
 * - `startup(ctx)` once, in the background, after the sidecar listens (it must not throw; log
 *   with `ctx.log`);
 * - `health(ctx)` on every `GET /health`; its fields go under `checks` in the answer (omitted when
 *   it returns none).
 *
 * Results other parts may want (a probed feature) are kept here and exported as functions.
 */
import type { SidecarContext } from './methods/context.js';
import { defineSettings, type SettingsSpec } from './settings.js';

export interface Probes {
  settings: SettingsSpec<unknown>;
  startup(ctx: SidecarContext): void | Promise<void>;
  health(ctx: SidecarContext): Record<string, unknown>;
}

export const probesSettings = defineSettings('probes', () => ({}));

export const probes: Probes = {
  settings: probesSettings,
  startup: () => {},
  health: () => ({}),
};
