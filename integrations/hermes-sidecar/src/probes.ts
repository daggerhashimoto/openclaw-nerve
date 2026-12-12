/**
 * Startup checks and health details (conformance and drift guard).
 *
 * The server calls:
 * - `startup(ctx)` once, in the background, after the sidecar listens and has read Hermes'
 *   `/health` (it must not throw; it logs with `ctx.log`);
 * - `health(ctx)` on every `GET /health`; its fields go under `checks` in the answer. They are
 *   there when there is something to report: a version outside the tested range, or routes that
 *   were probed. A sidecar on a tested Hermes whose routes were not probed adds nothing.
 *
 * What it checks:
 * - **The Hermes version.** `/health` reports Hermes' base version (src/hermes/capabilities.ts). One
 *   clear warning is logged when it is outside the versions this sidecar was tested against
 *   (`TESTED_HERMES`), or when Hermes cannot say. The check runs at startup with the version the
 *   server already read, and again when Hermes comes back after being unreachable or reports
 *   another version (a Hermes restarted on an update).
 * - **The routes the sidecar uses.** Each is asked a question with no side effect whose answer at
 *   the tested version is known from a capture (an unknown run id, a body without input), and
 *   judged by `classifyProbeAnswer`. The capabilities document is not used to tell what Hermes can
 *   do: it says `jobs_admin: false` while `/api/jobs` works, and leaves out routes the sidecar uses
 *   (test/fixtures/capabilities.json). By default (`HERMES_SIDECAR_PROBES_ROUTES=auto`) the
 *   routes are probed only when the version is outside the tested range or unknown, to say which
 *   features that drift touches; at the tested version the captures already say they are there.
 *   `always` probes them at every check (a Hermes built from a source checkout reports the version
 *   of its last release, so a changed route can hide behind a tested version); `off` never does.
 *   The one probe that posts to `/v1/runs` runs only with `always`: on a Hermes that is not the
 *   tested one, nothing guarantees a body without input is still refused before a run is made, so
 *   the default never posts a run.
 *
 * Hermes is re-checked by reading its public `/health` every `HERMES_SIDECAR_PROBES_INTERVAL_MS`,
 * and only while a client is connected (nobody to serve, nothing to poll for): the timer is
 * cleared when the last client goes, which includes the sidecar's own shutdown. A client that
 * connects after a quiet spell gets a check at once if the last one is older than the interval.
 *
 * The results are kept per sidecar (a WeakMap keyed by its context) and exported: `compatibility`
 * for anything that wants to know whether a feature's routes answered as tested.
 */
import type { SidecarContext } from './methods/context.js';
import type { RouteProbeRequest, RouteVerdict } from './hermes/capabilities.js';
import { defineSettings, type SettingsSpec } from './settings.js';

export interface Probes {
  settings: SettingsSpec<unknown>;
  startup(ctx: SidecarContext): void | Promise<void>;
  health(ctx: SidecarContext): Record<string, unknown>;
}

/**
 * The Hermes versions this sidecar was tested against, inclusive: Hermes Agent v1.0.0 at commit
 * 2e0157dd (the capture corpus and the end-to-end runs). Widen it only after the conformance suite
 * and the live checklist (docs/conformance.md) passed against the new version.
 */
export const TESTED_HERMES = { min: '1.0.0', max: '1.0.0', commit: '2e0157dd' } as const;

export type VersionVerdict = 'tested' | 'older' | 'newer' | 'unknown';

export interface VersionCheck {
  /** What Hermes reported (cut to 64 characters), or null when it reported nothing usable. */
  reported: string | null;
  verdict: VersionVerdict;
  tested: string;
}

function parseVersion(text: string): [number, number, number] | null {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

const TESTED_LABEL = TESTED_HERMES.min === TESTED_HERMES.max ? TESTED_HERMES.min : `${TESTED_HERMES.min} to ${TESTED_HERMES.max}`;

/**
 * Where a reported version stands against the tested range. Hermes reports `X.Y.Z` or `unknown`
 * (hermes_cli/version_info.py:259-276, :321-322); a version with a suffix (a pre-release) is not a
 * tested one, and anything else is unknown.
 */
export function checkVersion(reported: string | null): VersionCheck {
  const shown = reported === null ? null : reported.slice(0, 64);
  const base = { reported: shown, tested: TESTED_LABEL };
  if (shown === null) return { ...base, verdict: 'unknown' };
  const exact = parseVersion(shown);
  const core = exact ?? (/^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})[-+.]/.exec(shown.trim())?.slice(1, 4).map(Number) ?? null);
  if (!core) return { ...base, verdict: 'unknown' };
  const min = parseVersion(TESTED_HERMES.min)!;
  const max = parseVersion(TESTED_HERMES.max)!;
  if (compare(core, min) < 0) return { ...base, verdict: 'older' };
  if (compare(core, max) > 0) return { ...base, verdict: 'newer' };
  // Inside the range by its numbers, but a pre-release or build of it was not what was tested
  return { ...base, verdict: exact ? 'tested' : 'newer' };
}

// ─── The routes ────────────────────────────────────────────────────────────────

/** A feature of the sidecar and the group that owns it; `chat` is the core every turn needs. */
export type ProbeFeature = 'chat' | 'sessions' | 'models' | 'crons' | 'approvals' | 'questions';

export interface RouteProbe extends RouteProbeRequest {
  /** As Hermes' route table names it (api_server.py:1550-1584, api_server_runs.py:323-331). */
  route: string;
  feature: ProbeFeature;
  /** Asked only with `HERMES_SIDECAR_PROBES_ROUTES=always`: the question could start work on a Hermes that changed. */
  alwaysOnly?: true;
}

/** A run id Hermes never makes: its ids are `run_` and 32 hex digits (api_server_runs.py:858). */
const PROBE_RUN = 'run_nerve_sidecar_probe';
/**
 * A session id the API cannot create (longer than 256 characters, api_server.py:2589), so no real
 * session answers for it.
 */
const PROBE_SESSION = `nerve-sidecar-probe-${'0'.repeat(240)}`;

/**
 * Each route the sidecar's Hermes client uses, asked a question with no side effect, with the
 * answer Hermes v1.0.0 gave it (the capture named, in test/fixtures/conformance-*.json, or the handler).
 * Writes are probed only where the request cannot change anything: a run id that cannot exist, or
 * a run body Hermes refuses before it reads anything else. `POST /api/sessions`, `PATCH` and
 * `DELETE` are not probed: no question to them is certain to change nothing.
 */
export const ROUTE_PROBES: readonly RouteProbe[] = [
  // GET /api/sessions answers a list (api_server.py:1559 _handle_list_sessions)
  { feature: 'chat', route: 'GET /api/sessions', method: 'GET', path: ['api', 'sessions'], query: { limit: 1 }, expect: { status: 200 } },
  // An unknown session's messages (api_server_store.py:98-104; messages-error-unknown-session.json)
  { feature: 'chat', route: 'GET /api/sessions/{session_id}/messages', method: 'GET', path: ['api', 'sessions', PROBE_SESSION, 'messages'], query: { limit: 1 }, expect: { status: 404, code: 'session_not_found' } },
  // One message of an unknown session: the id is read, then the session looked up (api_server_store.py:160-170;
  // conformance-messages-single-error-unknown.json for the shape of the answer)
  { feature: 'chat', route: 'GET /api/sessions/{session_id}/messages/{message_id}', method: 'GET', path: ['api', 'sessions', PROBE_SESSION, 'messages', '1'], expect: { status: 404, code: 'session_not_found' } },
  // A run body without input is refused before a run is made at 1.0.0 (api_server_runs.py:805-831;
  // conformance-runs-start-error-no-input.json). Only with `always`: a Hermes that changed might take it
  { feature: 'chat', route: 'POST /v1/runs', method: 'POST', path: ['v1', 'runs'], body: {}, expect: { status: 400, code: null }, alwaysOnly: true },
  // An unknown run (api_server_runs.py:1287, :1294, :1546; conformance-runs-*-error-unknown.json)
  { feature: 'chat', route: 'GET /v1/runs/{run_id}', method: 'GET', path: ['v1', 'runs', PROBE_RUN], expect: { status: 404, code: 'run_not_found' } },
  { feature: 'chat', route: 'GET /v1/runs/{run_id}/events', method: 'GET', path: ['v1', 'runs', PROBE_RUN, 'events'], expect: { status: 404, code: 'run_not_found' } },
  { feature: 'chat', route: 'POST /v1/runs/{run_id}/stop', method: 'POST', path: ['v1', 'runs', PROBE_RUN, 'stop'], body: {}, expect: { status: 404, code: 'run_not_found' } },
  // An unknown session (api_server.py:2625; conformance-sessions-get-error-unknown.json)
  { feature: 'sessions', route: 'GET /api/sessions/{session_id}', method: 'GET', path: ['api', 'sessions', PROBE_SESSION], expect: { status: 404, code: 'session_not_found' } },
  // Model options and the detailed health document (api_server.py:2335, :2273)
  { feature: 'models', route: 'GET /api/model/options', method: 'GET', path: ['api', 'model', 'options'], expect: { status: 200 } },
  { feature: 'models', route: 'GET /health/detailed', method: 'GET', path: ['health', 'detailed'], expect: { status: 200 } },
  // Jobs work although capabilities says jobs_admin: false (api_server.py:1577 _handle_list_jobs)
  { feature: 'crons', route: 'GET /api/jobs', method: 'GET', path: ['api', 'jobs'], expect: { status: 200 } },
  // Answers to an unknown run (api_server_runs.py:1396, :1462; conformance-approvals-error-unknown-run.json,
  // conformance-clarify-error-unknown-run.json); the run is looked up before the body is read
  { feature: 'approvals', route: 'POST /v1/runs/{run_id}/approval', method: 'POST', path: ['v1', 'runs', PROBE_RUN, 'approval'], body: { choice: 'deny' }, expect: { status: 404, code: 'run_not_found' } },
  { feature: 'questions', route: 'POST /v1/runs/{run_id}/clarify', method: 'POST', path: ['v1', 'runs', PROBE_RUN, 'clarify'], body: { answer: '' }, expect: { status: 404, code: 'run_not_found' } },
  // The toolsets, where clarify is found (api_server.py:2395; toolsets.json)
  { feature: 'questions', route: 'GET /v1/toolsets', method: 'GET', path: ['v1', 'toolsets'], expect: { status: 200 } },
];

export interface RouteCheck {
  /** When the routes were last probed (ms), or null when they were not. */
  at: number | null;
  /** Each probed route's verdict, by its `route`. */
  verdicts: Record<string, RouteVerdict>;
}

export interface Compatibility {
  version: VersionCheck | null;
  routes: RouteCheck;
  /** When Hermes was last checked (ms), or null before the first check. */
  checkedAt: number | null;
}

// ─── Settings ──────────────────────────────────────────────────────────────────

export const probesSettings = defineSettings('probes', (read) => ({
  /** How often Hermes' /health is read while a client is connected; 0 turns the re-check off. */
  intervalMs: read.integer('HERMES_SIDECAR_PROBES_INTERVAL_MS', { default: 60_000, min: 0, max: 3_600_000 }),
  routes: read.oneOf('HERMES_SIDECAR_PROBES_ROUTES', ['auto', 'always', 'off'] as const, 'auto'),
  /** Deadline of one probe request. */
  timeoutMs: read.integer('HERMES_SIDECAR_PROBES_TIMEOUT_MS', { default: 5_000, min: 100, max: 60_000 }),
}));

// ─── State per sidecar ─────────────────────────────────────────────────────────

/** Warnings already logged, so a check repeated every minute does not repeat its warning. */
const MAX_WARNED = 32;

interface ProbeState {
  compat: Compatibility;
  /** Hermes answered the last read of /health. */
  reachable: boolean | null;
  running: Promise<void> | null;
  /** When Hermes was last read for a check (ms), answered or not. */
  lastReadAt: number;
  /**
   * The server's version that last prompted a read. The server keeps the last version it read when
   * Hermes stops sending one, so the same stale value must not prompt a read on every request.
   */
  promptedBy: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  warned: Set<string>;
  attached: boolean;
}

const STATES = new WeakMap<SidecarContext, ProbeState>();

function stateOf(ctx: SidecarContext): ProbeState {
  let state = STATES.get(ctx);
  if (!state) {
    state = {
      compat: { version: null, routes: { at: null, verdicts: {} }, checkedAt: null },
      reachable: null,
      running: null,
      lastReadAt: 0,
      promptedBy: null,
      timer: null,
      warned: new Set(),
      attached: false,
    };
    STATES.set(ctx, state);
  }
  return state;
}

/** What the last check found, or null before the sidecar's first check. */
export function compatibility(ctx: SidecarContext): Compatibility | null {
  const state = STATES.get(ctx);
  if (!state || state.compat.checkedAt === null) return null;
  return {
    version: state.compat.version,
    routes: { at: state.compat.routes.at, verdicts: { ...state.compat.routes.verdicts } },
    checkedAt: state.compat.checkedAt,
  };
}

/** The probes a check asks: every one with `always`, all but the `alwaysOnly` ones otherwise. */
export function probesFor(mode: 'auto' | 'always'): RouteProbe[] {
  return ROUTE_PROBES.filter((probe) => mode === 'always' || !probe.alwaysOnly);
}

/**
 * Whether every route of a feature that the last check probed answered as tested: true, false, or
 * null when none of them was probed.
 */
export function featureRoutesOk(ctx: SidecarContext, feature: ProbeFeature): boolean | null {
  const verdicts = STATES.get(ctx)?.compat.routes.verdicts ?? {};
  const probed = ROUTE_PROBES.filter((probe) => probe.feature === feature && verdicts[probe.route] !== undefined);
  if (probed.length === 0) return null;
  return probed.every((probe) => verdicts[probe.route] === 'ok');
}

function warnOnce(ctx: SidecarContext, state: ProbeState, key: string, message: string, fields: Record<string, unknown>): void {
  if (state.warned.has(key)) return;
  if (state.warned.size >= MAX_WARNED) state.warned.delete(state.warned.values().next().value as string);
  state.warned.add(key);
  ctx.log.warn(message, fields);
}

const FEATURE_WORDS: Record<ProbeFeature, string> = {
  chat: 'chat will fail',
  sessions: 'session management may fail',
  models: 'the model list and status may fail',
  crons: 'crons may fail',
  approvals: 'approvals may fail',
  questions: 'questions may fail',
};

async function probeRoutes(ctx: SidecarContext, state: ProbeState, mode: 'auto' | 'always', timeoutMs: number): Promise<void> {
  const results = await Promise.all(probesFor(mode).map(async (probe) => ({
    probe,
    result: await ctx.hermes.capabilities.probeRoute(probe, { timeoutMs }),
  })));
  const verdicts: Record<string, RouteVerdict> = {};
  for (const { probe, result } of results) verdicts[probe.route] = result.verdict;
  state.compat.routes = { at: Date.now(), verdicts };
  const bad = results.filter(({ result }) => result.verdict === 'missing' || result.verdict === 'changed');
  if (bad.length > 0) {
    const features = [...new Set(bad.map(({ probe }) => probe.feature))];
    const routes = bad.map(({ probe, result }) => `${probe.route} (${result.verdict}${result.status !== null ? `, ${result.status}` : ''})`);
    warnOnce(ctx, state, `routes:${routes.join(',')}`, `Hermes does not answer some routes the sidecar uses as Hermes ${TESTED_LABEL} did: ${features.map((f) => FEATURE_WORDS[f]).join('; ')}. See docs/conformance.md.`, { routes });
  }
  if (results.some(({ result }) => result.verdict === 'unauthorized')) {
    warnOnce(ctx, state, 'routes:unauthorized', 'Hermes refused the API key while the sidecar checked its routes: check HERMES_API_KEY against Hermes\' API_SERVER_KEY', {});
  }
}

/** One check: the version, then the routes when the setting asks for it. */
async function check(ctx: SidecarContext, state: ProbeState, reported: string | null): Promise<void> {
  const settings = ctx.settings.get(probesSettings);
  const version = checkVersion(reported);
  // Route results belong to the version they were probed under: a new version never shows them,
  // even while its own probes are out (the same version keeps them until new ones replace them)
  if (state.compat.version?.reported !== version.reported) state.compat.routes = { at: null, verdicts: {} };
  state.compat.version = version;
  state.compat.checkedAt = Date.now();
  if (version.verdict === 'unknown') {
    warnOnce(ctx, state, `version:unknown:${version.reported ?? ''}`, `Hermes did not report a version the sidecar can read; it was tested against Hermes ${TESTED_LABEL}. See docs/conformance.md.`, { reported: version.reported });
  } else if (version.verdict !== 'tested') {
    warnOnce(ctx, state, `version:${version.reported}`, `Hermes ${version.reported} is ${version.verdict} than the Hermes this sidecar was tested against (${TESTED_LABEL}). It may work; if something breaks, see docs/conformance.md.`, { reported: version.reported });
  }
  const probe = settings.routes === 'always' || (settings.routes === 'auto' && version.verdict !== 'tested');
  if (probe) await probeRoutes(ctx, state, settings.routes === 'always' ? 'always' : 'auto', settings.timeoutMs);
  // Verdicts of an earlier Hermes say nothing about this one
  else state.compat.routes = { at: null, verdicts: {} };
}

/**
 * Run a check unless one is going; never rejects. `serverVersion` is the server's version a
 * `/health` request saw when it asked for this read. With `always`, every answered read checks the
 * routes again (a route can change behind the same version); otherwise only a Hermes that came
 * back, or that reports another version (none included), is checked again.
 */
function runCheck(ctx: SidecarContext, state: ProbeState, read: () => Promise<{ reachable: boolean; version: string | null }>, serverVersion?: string | null): Promise<void> {
  if (state.running) return state.running;
  state.running = (async () => {
    const before = { reachable: state.reachable, version: state.compat.version?.reported ?? null, checked: state.compat.checkedAt !== null };
    state.lastReadAt = Date.now();
    const now = await read();
    state.reachable = now.reachable;
    if (!now.reachable) return;
    // The server's version this read was made under is accounted for, once the read got an answer
    // (a read that failed leaves it to prompt another)
    if (serverVersion !== undefined) state.promptedBy = serverVersion;
    const version = now.version === null ? null : now.version.slice(0, 64);
    const changed = !before.checked || before.reachable === false || version !== before.version;
    if (changed || ctx.settings.get(probesSettings).routes === 'always') await check(ctx, state, version);
    else state.compat.checkedAt = Date.now();
  })().catch((err: unknown) => {
    ctx.log.error('Hermes compatibility check failed', { error: err });
  }).finally(() => {
    state.running = null;
  });
  return state.running;
}

async function readHealth(ctx: SidecarContext, timeoutMs: number): Promise<{ reachable: boolean; version: string | null }> {
  try {
    const health = await ctx.hermes.capabilities.health({ timeoutMs });
    return { reachable: health.ok, version: health.version };
  } catch {
    return { reachable: false, version: null };
  }
}

function disarm(state: ProbeState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
}

/** Arm the next re-check while a client is connected; a no-op when one is armed or the setting is 0. */
function arm(ctx: SidecarContext, state: ProbeState): void {
  const { intervalMs, timeoutMs } = ctx.settings.get(probesSettings);
  if (intervalMs === 0 || state.timer || ctx.hub.readyCount === 0) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    if (ctx.hub.readyCount === 0) return;
    void runCheck(ctx, state, () => readHealth(ctx, timeoutMs)).then(() => arm(ctx, state));
  }, intervalMs);
  state.timer.unref();
}

function attach(ctx: SidecarContext, state: ProbeState): void {
  if (state.attached) return;
  state.attached = true;
  const { intervalMs, timeoutMs } = ctx.settings.get(probesSettings);
  ctx.hub.onReady(() => {
    // The first check, whatever the interval (startup leaves it here when it had no version to use);
    // later ones once the last is older than the interval
    const first = state.compat.checkedAt === null;
    const stale = first || Date.now() - state.compat.checkedAt! >= intervalMs;
    if (first || (intervalMs > 0 && stale)) void runCheck(ctx, state, () => readHealth(ctx, timeoutMs)).then(() => arm(ctx, state));
    else arm(ctx, state);
  });
  // The last client gone (the sidecar's shutdown closes them all): stop polling
  ctx.hub.onClose(() => {
    if (ctx.hub.readyCount === 0) disarm(state);
  });
}

export const probes: Probes = {
  settings: probesSettings,

  async startup(ctx) {
    const state = stateOf(ctx);
    // The server read /health just before this: use what it found rather than ask again. With no
    // version (Hermes did not answer, or sent none) there is nothing to check yet, and this does not
    // read Hermes itself: the server calls it once its own read settles, which can be after the
    // sidecar began to stop (close stops waiting for that read and closes the Hermes client), and a
    // read started then would outlive the sidecar. The first check waits for what happens only while
    // the sidecar serves: a client connecting, a /health request, the poll.
    const version = ctx.hermesVersion();
    if (version !== null) await runCheck(ctx, state, async () => ({ reachable: true, version }));
    attach(ctx, state);
    arm(ctx, state);
  },

  health(ctx) {
    // A request can come before startup ran (it runs once the server's first read settles): it
    // prompts the first check all the same
    const state = stateOf(ctx);
    // Check again from a read of Hermes of its own, in the background, when: no check ran yet
    // (Hermes was not there at startup); the server read another version than the last check saw
    // (the server's version can be older than the last check's, and it keeps the last version it
    // read when Hermes stops sending one, so it only prompts a read and is never the answer); or the
    // last read is older than the interval (no client is connected to poll, and Hermes may have
    // changed in a way the server's version does not show, such as no longer reporting one)
    const { intervalMs, timeoutMs } = ctx.settings.get(probesSettings);
    const seen = ctx.hermesVersion();
    const { version, routes } = state.compat;
    const due = intervalMs > 0 && Date.now() - state.lastReadAt >= intervalMs;
    const observed = seen === null ? null : seen.slice(0, 64);
    // A server version that differs from the last check prompts one read; the same one again, once
    // a read answered under it, does not
    const differs = observed !== null && observed !== (version?.reported ?? null) && observed !== state.promptedBy;
    if (state.compat.checkedAt === null || due || differs) {
      void runCheck(ctx, state, () => readHealth(ctx, timeoutMs), observed);
    }
    if (state.compat.checkedAt === null) return {};
    if (version?.verdict === 'tested' && routes.at === null) return {};
    const problems = Object.entries(routes.verdicts).filter(([, verdict]) => verdict !== 'ok');
    return {
      hermesVersion: version ? { reported: version.reported, tested: version.tested, verdict: version.verdict } : null,
      routes: routes.at === null
        ? { probed: false }
        : { probed: true, at: routes.at, ok: problems.length === 0, problems: Object.fromEntries(problems) },
    };
  },
};
