/**
 * The startup compatibility check. The Hermes version against the tested range, the routes
 * the sidecar uses probed without side effects (never by the capabilities document), the re-check
 * when Hermes comes back or comes back as another version, and what `/health` reports.
 *
 * Planted drift on the Hermes side: another version (`fakeHealth`), a route taken away or answering
 * otherwise (`fake.failNext`), a refused key, and a `/health` that answers garbage.
 */
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyProbeAnswer } from '../../src/hermes/capabilities.js';
import type { Logger, LogFields } from '../../src/log.js';
import { checkVersion, compatibility, featureRoutesOk, ROUTE_PROBES, TESTED_HERMES } from '../../src/probes.js';
import { fakeHealth } from '../fake-hermes/capabilities.js';
import { sleep, startHarness, type Harness } from '../helpers/harness.js';

let h: Harness | null = null;

afterEach(async () => {
  vi.useRealTimers();
  await h?.close();
  h = null;
});

interface Line { level: string; message: string; fields?: LogFields }

function recorder(): Logger & { lines: Line[]; warnings(): Line[] } {
  const lines: Line[] = [];
  const push = (level: string) => (message: string, fields?: LogFields) => { lines.push({ level, message, fields }); };
  return { lines, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), warnings: () => lines.filter((l) => l.level === 'warn') };
}

function get(port: number, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
    }).on('error', reject);
  });
}

// performance.now, not Date: some tests freeze Date
async function until(test: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!test()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/**
 * Count the probes' own reads of Hermes' /health, and fail the next `fail` of them. The probes ask
 * with options (their deadline), the server without: its reads are left alone and not counted.
 */
function probeReads(harness: Harness, fail = 0): { count: number; fail: number } {
  const caps = harness.sidecar.ctx.hermes.capabilities;
  const real = caps.health.bind(caps);
  const counter = { count: 0, fail };
  caps.health = (options) => {
    if (options) {
      counter.count += 1;
      if (counter.fail > 0) {
        counter.fail -= 1;
        return Promise.reject(new Error('the probe read failed (test)'));
      }
    }
    return real(options);
  };
  return counter;
}

/**
 * Freeze the clock the probes and the server's /health cache read (Date only: sockets and timers
 * stay real), and return a function that moves it on.
 */
function freezeDate(): (ms: number) => void {
  let now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  return (ms) => {
    now += ms;
    vi.setSystemTime(now);
  };
}

const probePaths = (fake: Harness['fake']) => fake.requests.filter((r) => r.path.includes('nerve-sidecar-probe') || r.path.includes('run_nerve_sidecar_probe'));
const healthReads = (fake: Harness['fake']) => fake.requests.filter((r) => r.path === '/health').length;
const CHAT_ROUTES = ROUTE_PROBES.filter((p) => p.feature === 'chat' && !p.alwaysOnly).map((p) => p.route);
const runPosts = (fake: Harness['fake']) => fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs');

describe('the verdict on one probe answer', () => {
  it('tells a route that answered as tested from one that is missing, changed, refused or out of reach', () => {
    const unknownRun = { status: 404, code: 'run_not_found' };
    const list = { status: 200 };
    const cases: Array<[typeof unknownRun | typeof list, { status: number | null; code: string | null; failed: 'network' | 'timeout' | 'other' | null }, string]> = [
      [unknownRun, { status: 404, code: 'run_not_found', failed: null }, 'ok'],
      [list, { status: 200, code: null, failed: null }, 'ok'],
      // aiohttp's own 404 for an unknown path carries no Hermes code (test/fixtures/conformance-unknown-route.json)
      [unknownRun, { status: 404, code: null, failed: null }, 'missing'],
      [list, { status: 404, code: null, failed: null }, 'missing'],
      [list, { status: 405, code: null, failed: null }, 'missing'],
      // Another handler's code, a success for an id that cannot exist, a new refusal
      [unknownRun, { status: 404, code: 'not_found', failed: null }, 'changed'],
      [unknownRun, { status: 200, code: null, failed: null }, 'changed'],
      [{ status: 400, code: null } as never, { status: 400, code: 'invalid_body', failed: null }, 'changed'],
      [list, { status: 302, code: null, failed: null }, 'changed'],
      [list, { status: null, code: null, failed: 'other' }, 'changed'],
      // test/fixtures/conformance-auth-sessions-wrongkey.json
      [list, { status: 401, code: 'gateway_auth_failed', failed: null }, 'unauthorized'],
      [list, { status: 403, code: null, failed: null }, 'unauthorized'],
      [list, { status: 429, code: null, failed: null }, 'unreachable'],
      [list, { status: 503, code: null, failed: null }, 'unreachable'],
      [list, { status: null, code: null, failed: 'network' }, 'unreachable'],
      [list, { status: null, code: null, failed: 'timeout' }, 'unreachable'],
    ];
    for (const [expectAnswer, answer, verdict] of cases) {
      expect(classifyProbeAnswer(expectAnswer, answer), JSON.stringify({ expectAnswer, answer })).toBe(verdict);
    }
  });
});

describe('the version against the tested range', () => {
  it('names a version tested, older, newer or unknown', () => {
    expect(TESTED_HERMES).toMatchObject({ min: '1.0.0', max: '1.0.0' });
    expect(checkVersion('1.0.0').verdict).toBe('tested');
    expect(checkVersion('v1.0.0').verdict).toBe('tested');
    expect(checkVersion('0.9.9').verdict).toBe('older');
    expect(checkVersion('1.0.1').verdict).toBe('newer');
    expect(checkVersion('2.0.0').verdict).toBe('newer');
    // A pre-release or build of the tested version is not the tested version
    expect(checkVersion('1.0.0-rc.1').verdict).toBe('newer');
    expect(checkVersion('1.0.0+commit.20261209').verdict).toBe('newer');
    // What Hermes reports without an install stamp or git (hermes_cli/version_info.py:321-322)
    expect(checkVersion('unknown').verdict).toBe('unknown');
    expect(checkVersion(null).verdict).toBe('unknown');
    expect(checkVersion('').verdict).toBe('unknown');
    expect(checkVersion('1.0').verdict).toBe('unknown');
    expect(checkVersion('9'.repeat(500)).reported).toHaveLength(64);
  });
});

describe('at startup', () => {
  it('on the tested Hermes: no warning, no probe sent, and nothing added to /health', async () => {
    const log = recorder();
    h = await startHarness({ log });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    expect(compatibility(h.sidecar.ctx)).toMatchObject({ version: { reported: '1.0.0', verdict: 'tested' }, routes: { at: null } });
    expect(log.warnings()).toEqual([]);
    expect(probePaths(h.fake)).toEqual([]);
    // The server read /health once; the check used what it found
    expect(healthReads(h.fake)).toBe(1);
    expect((await get(h.sidecar.port, '/health')).body).toEqual({ ok: true, status: 'live', hermes: 'ok', hermesVersion: '1.0.0' });
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBeNull();
    c.close();
  });

  it('on a newer Hermes: one clear warning, the routes probed with no side effect, and both in /health', async () => {
    const log = recorder();
    h = await startHarness({ log, seed: (fake) => { fakeHealth(fake).version = '1.1.0'; } });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    const sessions = h.fake.store.sessions.size;
    const runs = h.fake.store.runs.size;
    const compat = compatibility(h.sidecar.ctx)!;
    expect(compat.version).toEqual({ reported: '1.1.0', verdict: 'newer', tested: '1.0.0' });
    for (const route of CHAT_ROUTES) expect(compat.routes.verdicts[route], route).toBe('ok');
    for (const route of ['GET /api/sessions/{session_id}', 'GET /health/detailed', 'POST /v1/runs/{run_id}/approval', 'POST /v1/runs/{run_id}/clarify', 'GET /v1/toolsets']) {
      expect(compat.routes.verdicts[route], route).toBe('ok');
    }
    // Routes of groups whose fake areas may not be in this tree: there as tested, or not served by the fake
    for (const route of ['GET /api/model/options', 'GET /api/jobs']) expect(['ok', 'missing'], route).toContain(compat.routes.verdicts[route]);
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(true);

    const versionWarnings = log.warnings().filter((l) => l.message.includes('1.1.0'));
    expect(versionWarnings).toHaveLength(1);
    expect(versionWarnings[0].message).toBe('Hermes 1.1.0 is newer than the Hermes this sidecar was tested against (1.0.0). It may work; if something breaks, see docs/conformance.md.');

    // Nothing was made or changed: no session, no run, no write but to a run that cannot exist
    expect(h.fake.store.sessions.size).toBe(sessions);
    expect(h.fake.store.runs.size).toBe(runs);
    const writes = h.fake.requests.filter((r) => r.method !== 'GET');
    expect(writes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'POST /v1/runs/run_nerve_sidecar_probe/approval',
      'POST /v1/runs/run_nerve_sidecar_probe/clarify',
      'POST /v1/runs/run_nerve_sidecar_probe/stop',
    ]);
    expect(compat.routes.verdicts['POST /v1/runs']).toBeUndefined();
    // The capabilities document is never asked
    expect(h.fake.requests.some((r) => r.path === '/v1/capabilities')).toBe(false);

    const health = (await get(h.sidecar.port, '/health')).body;
    expect(health).toMatchObject({
      ok: true,
      hermesVersion: '1.1.0',
      checks: { hermesVersion: { reported: '1.1.0', tested: '1.0.0', verdict: 'newer' }, routes: { probed: true } },
    });
  });

  it('names the routes that are missing or answer otherwise, and what fails with them', async () => {
    const log = recorder();
    h = await startHarness({
      log,
      seed: (fake) => {
        fakeHealth(fake).version = '2.0.0';
        // A route gone (the router answers 405 for another method on a known path)
        fake.failNext('GET', '/v1/runs/:runId/events', 405);
        // A route that answers with a code the sidecar does not know
        fake.failNext('POST', '/v1/runs/:runId/approval', 404, { code: 'no_such_run' });
        // A route that refuses what it took before
        fake.failNext('GET', '/api/sessions', 422);
      },
    });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    const { verdicts } = compatibility(h.sidecar.ctx)!.routes;
    expect(verdicts['GET /v1/runs/{run_id}/events']).toBe('missing');
    expect(verdicts['POST /v1/runs/{run_id}/approval']).toBe('changed');
    expect(verdicts['GET /api/sessions']).toBe('changed');
    expect(verdicts['GET /v1/runs/{run_id}']).toBe('ok');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(false);
    expect(featureRoutesOk(h.sidecar.ctx, 'approvals')).toBe(false);
    expect(featureRoutesOk(h.sidecar.ctx, 'questions')).toBe(true);
    const routeWarning = log.warnings().find((l) => l.message.startsWith('Hermes does not answer some routes'))!;
    expect(routeWarning.message).toContain('chat will fail');
    expect(routeWarning.message).toContain('approvals may fail');
    expect(routeWarning.fields?.routes).toEqual(expect.arrayContaining([
      'GET /v1/runs/{run_id}/events (missing, 405)',
      'GET /api/sessions (changed, 422)',
      'POST /v1/runs/{run_id}/approval (changed, 404)',
    ]));
    const health = (await get(h.sidecar.port, '/health')).body as { checks: { routes: { ok: boolean; problems: Record<string, string> } } };
    expect(health.checks.routes.ok).toBe(false);
    expect(health.checks.routes.problems).toMatchObject({ 'GET /v1/runs/{run_id}/events': 'missing', 'GET /api/sessions': 'changed' });
  });

  it('says so when Hermes refuses the key, without naming it', async () => {
    const log = recorder();
    const wrongKey = 'wrong-hermes-key-0123456789abcdef';
    h = await startHarness({ log, env: { HERMES_API_KEY: wrongKey, HERMES_SIDECAR_PROBES_ROUTES: 'always' } });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(compatibility(h.sidecar.ctx)!.routes.verdicts['GET /api/sessions']).toBe('unauthorized');
    const warning = log.warnings().find((l) => l.message.includes('refused the API key'))!;
    expect(warning.message).toContain('HERMES_API_KEY');
    expect(JSON.stringify(log.lines)).not.toContain(wrongKey);
  });

  it('in the default mode never posts to /v1/runs, so no run can be made, whatever the version', async () => {
    for (const reported of ['1.0.0', '1.3.0', 'unknown']) {
      h = await startHarness({ seed: (fake) => { fakeHealth(fake).version = reported; } });
      const c = await h.client();
      await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
      if (reported !== '1.0.0') await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
      expect(runPosts(h.fake), reported).toEqual([]);
      expect(h.fake.store.runs.size, reported).toBe(0);
      expect(compatibility(h.sidecar.ctx)!.routes.verdicts['POST /v1/runs'], reported).toBeUndefined();
      c.close();
      await h.close();
      h = null;
    }
  });

  it('probes at the tested version with `always`, POST /v1/runs included, and makes no run', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_ROUTES: 'always' } });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(compatibility(h.sidecar.ctx)!.version?.verdict).toBe('tested');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(true);
    expect(compatibility(h.sidecar.ctx)!.routes.verdicts['POST /v1/runs']).toBe('ok');
    expect(runPosts(h.fake).map((r) => r.body)).toEqual([{}]);
    expect(h.fake.store.runs.size).toBe(0);
    expect((await get(h.sidecar.port, '/health')).body).toMatchObject({ checks: { routes: { probed: true, ok: expect.any(Boolean) } } });
    await h.close();

    // A Hermes that refuses differently now: the post is judged, not trusted
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_ROUTES: 'always' }, seed: (fake) => { fake.failNext('POST', '/v1/runs', 422); } });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(compatibility(h.sidecar.ctx)!.routes.verdicts['POST /v1/runs']).toBe('changed');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(false);
    await h.close();

    const log = recorder();
    h = await startHarness({ log, env: { HERMES_SIDECAR_PROBES_ROUTES: 'off' }, seed: (fake) => { fakeHealth(fake).version = '1.2.3'; } });
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    await sleep(50);
    expect(probePaths(h.fake)).toEqual([]);
    expect(log.warnings().map((l) => l.message)).toEqual([expect.stringContaining('Hermes 1.2.3 is newer')]);
  });

  it('refuses a setting it does not know, naming the variable and not the value', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_PROBES_ROUTES: 'sometimes-secret' } })).rejects.toThrow(/HERMES_SIDECAR_PROBES_ROUTES/);
    await expect(startHarness({ env: { HERMES_SIDECAR_PROBES_ROUTES: 'sometimes-secret' } })).rejects.not.toThrow(/sometimes-secret/);
    await expect(startHarness({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '-5' } })).rejects.toThrow(/HERMES_SIDECAR_PROBES_INTERVAL_MS/);
  });
});

describe('a Hermes that answers /health with garbage', () => {
  it('takes a /health that is not Hermes\' answer as Hermes not there yet, and checks once it is', async () => {
    const log = recorder();
    h = await startHarness({
      log,
      env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' },
      seed: (fake) => { fakeHealth(fake).raw = { status: 200, body: '<html>proxy error</html>', contentType: 'text/html' }; },
    });
    // The server's startup read gets the page; startup reads no more, and a /health request tries again
    await until(() => healthReads(h!.fake) >= 1, 'the server\'s startup read');
    expect((await get(h.sidecar.port, '/health')).status).toBe(503);
    await until(() => healthReads(h!.fake) >= 2, 'the read that request prompted');
    expect(compatibility(h.sidecar.ctx)).toBeNull();
    expect(log.warnings().filter((l) => l.message.startsWith('Hermes did not report'))).toEqual([]);
    fakeHealth(h.fake).raw = null;
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the check once Hermes answers');
    expect(compatibility(h.sidecar.ctx)!.version?.verdict).toBe('tested');
    c.close();
  });

  for (const [label, raw] of [
    ['a version that is not a string', { status: 200, body: JSON.stringify({ status: 'ok', version: 42 }), contentType: 'application/json' }],
    ['the version Hermes reports without a stamp', { status: 200, body: JSON.stringify({ status: 'ok', platform: 'hermes-agent', version: 'unknown' }), contentType: 'application/json' }],
  ] as const) {
    it(`warns once that it cannot tell the version (${label}), and stays up`, async () => {
      const log = recorder();
      h = await startHarness({ log, seed: (fake) => { fakeHealth(fake).raw = raw; } });
      // With no version from the server's read, the first check waits for a request (or a client)
      await get(h.sidecar.port, '/health');
      await until(() => compatibility(h!.sidecar.ctx) !== null, 'the first check');
      const compat = compatibility(h.sidecar.ctx)!;
      expect(compat.version?.verdict).toBe('unknown');
      expect(log.warnings().filter((l) => l.message.startsWith('Hermes did not report a version'))).toHaveLength(1);
      // The chat core still works
      fakeHealth(h.fake).raw = null;
      const c = await h.client();
      await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'still here?', idempotencyKey: `garbage-${label.length}` });
      await c.waitForRunEnd(`garbage-${label.length}`);
    });
  }
});

describe('after startup', () => {
  it('checks again when Hermes comes back, warns for the new version once, and probes its routes', async () => {
    const log = recorder();
    h = await startHarness({ log, env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '40' } });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    expect(log.warnings()).toEqual([]);

    // Hermes stops, and starts again updated
    await h.fake.down();
    await sleep(120);
    fakeHealth(h.fake).version = '1.4.0';
    await h.fake.up();
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.4.0', 'the re-check');
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(true);
    // Checked many times since; warned once
    const reads = healthReads(h.fake);
    await until(() => healthReads(h!.fake) >= reads + 3, 'more reads');
    expect(log.warnings().filter((l) => l.message.includes('1.4.0'))).toHaveLength(1);
    c.close();
  });

  it('notices a version change the server saw on a /health request', async () => {
    const log = recorder();
    // No polling: only the server's own read of /health can tell
    h = await startHarness({ log, env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '0' } });
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    fakeHealth(h.fake).version = '1.0.7';
    await sleep(2_050); // past the server's 2 s cache of /health
    await get(h.sidecar.port, '/health');
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.0.7', 'the re-check');
    expect(log.warnings().map((l) => l.message)).toEqual(expect.arrayContaining([expect.stringContaining('Hermes 1.0.7 is newer')]));
  });

  it('polls only while a client is connected, and not at all once the sidecar stopped', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' } });
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    await sleep(150);
    // Nobody connected: Hermes is left alone
    expect(healthReads(h.fake)).toBe(1);
    const c = await h.client();
    await until(() => healthReads(h!.fake) >= 3, 'polling while connected');
    c.close();
    await until(() => h!.sidecar.ctx.hub.readyCount === 0, 'the client gone');
    await sleep(40);
    const quiet = healthReads(h.fake);
    await sleep(150);
    expect(healthReads(h.fake)).toBe(quiet);

    // Connected again, then the sidecar stops with the client still there: no read after the stop
    await h.client();
    await until(() => healthReads(h!.fake) > quiet, 'polling again');
    await h.sidecar.close();
    const stopped = healthReads(h.fake);
    await sleep(150);
    expect(healthReads(h.fake)).toBe(stopped);
  });
});

describe('what a check keeps from the one before it', () => {
  it('drops the route verdicts of an earlier Hermes when the next one needs no probes', async () => {
    h = await startHarness({
      env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' },
      seed: (fake) => {
        fakeHealth(fake).version = '2.0.0';
        fake.failNext('GET', '/v1/runs/:runId/events', 405);
      },
    });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(false);
    // Hermes is replaced by the tested release
    fakeHealth(h.fake).version = null;
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'tested', 'the re-check');
    expect(compatibility(h.sidecar.ctx)!.routes).toEqual({ at: null, verdicts: {} });
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBeNull();
    expect((await get(h.sidecar.port, '/health')).body.checks).toBeUndefined();
    c.close();
  });

  it('checks again when Hermes stops reporting a version it can read', async () => {
    const log = recorder();
    h = await startHarness({ log, env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' } });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    expect(log.warnings()).toEqual([]);
    fakeHealth(h.fake).raw = { status: 200, body: JSON.stringify({ status: 'ok', platform: 'hermes-agent' }), contentType: 'application/json' };
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'unknown', 'the re-check');
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(log.warnings().filter((l) => l.message.startsWith('Hermes did not report a version'))).toHaveLength(1);
    c.close();
  });

  it('probes the routes at every check with `always`, so a route that changes behind the same version is found', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_ROUTES: 'always', HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' } });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the route probes');
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(true);
    // Same version; one route now gone
    h.fake.failNext('GET', '/v1/runs/:runId/events', 405, { times: 1_000 });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.verdicts['GET /v1/runs/{run_id}/events'] === 'missing', 'a later probe');
    expect(compatibility(h.sidecar.ctx)!.version?.reported).toBe('1.0.0');
    c.close();
  });

  it('runs the first check from a /health request when Hermes was not there at startup', async () => {
    const log = recorder();
    // No polling: only a /health request can prompt it
    h = await startHarness({
      log,
      env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '0' },
      seed: async (fake) => {
        fakeHealth(fake).version = '1.5.0';
        await fake.down();
      },
    });
    await sleep(150);
    expect(compatibility(h.sidecar.ctx)).toBeNull();
    await h.fake.up();
    await get(h.sidecar.port, '/health');
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.5.0', 'the first check');
    expect(log.warnings().map((l) => l.message)).toEqual(expect.arrayContaining([expect.stringContaining('Hermes 1.5.0 is newer')]));
  });

  it('does not let the server\'s older read of the version undo a newer check', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' } });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx) !== null, 'the startup check');
    // A poll sees Hermes updated; the server still holds the version it read at startup
    fakeHealth(h.fake).version = '1.6.0';
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.6.0', 'the poll');
    c.close();
    await until(() => h!.sidecar.ctx.hub.readyCount === 0, 'polling stopped');
    expect(h.sidecar.ctx.hermesVersion()).toBe('1.0.0');
    await get(h.sidecar.port, '/health');
    await sleep(150);
    expect(compatibility(h.sidecar.ctx)!.version?.reported).toBe('1.6.0');
  });
});

describe('a /health request with no client connected', () => {
  it('reads Hermes again once the last read is older than the interval, and finds a version that is gone', async () => {
    const log = recorder();
    h = await startHarness({ log, env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '60' } });
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'tested', 'the startup check');
    // Nobody connected, so nothing polls; Hermes now answers without a version, which the server's cached read does not show
    fakeHealth(h.fake).raw = { status: 200, body: JSON.stringify({ status: 'ok', platform: 'hermes-agent' }), contentType: 'application/json' };
    await sleep(100);
    await get(h.sidecar.port, '/health');
    expect(h.sidecar.ctx.hermesVersion()).toBe('1.0.0');
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'unknown', 'the re-check');
    expect(log.warnings().filter((l) => l.message.startsWith('Hermes did not report a version'))).toHaveLength(1);
  });

  it('does not read Hermes on every request for a server version it already read for', async () => {
    // No route probes: a check ends at once, so a running check cannot hide a read the next request makes
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '1500', HERMES_SIDECAR_PROBES_ROUTES: 'off' } });
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'tested', 'the startup check');
    const advance = freezeDate();
    const reads = probeReads(h);
    // Hermes stops reporting a version; past the interval (and the server's 2 s cache), a request finds it
    fakeHealth(h.fake).raw = { status: 200, body: JSON.stringify({ status: 'ok', platform: 'hermes-agent' }), contentType: 'application/json' };
    advance(2_100);
    await get(h.sidecar.port, '/health');
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'unknown', 'the re-check');
    expect(reads.count).toBe(1);
    // The server still says 1.0.0 (it keeps the last version it read), which differs from the check's none.
    // The clock stands still: inside the interval and the server's cache, requests read Hermes no more
    expect(h.sidecar.ctx.hermesVersion()).toBe('1.0.0');
    for (let i = 0; i < 3; i++) await get(h.sidecar.port, '/health');
    expect(reads.count).toBe(1);
  });

  it('reads again for a server version whose read failed', async () => {
    // No polling and no interval reads: only the server's version can prompt a read
    h = await startHarness({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '0', HERMES_SIDECAR_PROBES_ROUTES: 'off' } });
    await until(() => compatibility(h!.sidecar.ctx)?.version?.verdict === 'tested', 'the startup check');
    const advance = freezeDate();
    const reads = probeReads(h, 1);
    fakeHealth(h.fake).version = '1.7.0';
    // Past the server's cache: the server reads 1.7.0, and the probes' read under it fails
    advance(2_100);
    await get(h.sidecar.port, '/health');
    expect(h.sidecar.ctx.hermesVersion()).toBe('1.7.0');
    await until(() => h!.sidecar.ctx.hermesVersion() === '1.7.0' && reads.count === 1 && reads.fail === 0, 'the failed read');
    expect(compatibility(h.sidecar.ctx)!.version?.reported).toBe('1.0.0');
    // The next request (the clock stands still: inside the server's cache) reads again, and this one answers
    await get(h.sidecar.port, '/health');
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.7.0', 'the retried read');
    expect(reads.count).toBe(2);
  });
});

describe('what a check shows while it runs, and after the sidecar stopped', () => {
  it('never shows a new version beside the route results of the one before it', async () => {
    h = await startHarness({
      env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '30' },
      seed: (fake) => {
        fakeHealth(fake).version = '1.1.0';
        fake.failNext('GET', '/v1/runs/:runId/events', 405);
      },
    });
    const c = await h.client();
    await until(() => compatibility(h!.sidecar.ctx)?.routes.verdicts['GET /v1/runs/{run_id}/events'] === 'missing', 'the 1.1.0 probes');
    // Hermes comes back as 1.2.0; its probes take a while
    h.fake.delayNext('GET', '/v1/runs/:runId', 4_000);
    fakeHealth(h.fake).version = '1.2.0';
    await until(() => compatibility(h!.sidecar.ctx)?.version?.reported === '1.2.0', 'the re-check');
    expect(compatibility(h.sidecar.ctx)!.routes).toEqual({ at: null, verdicts: {} });
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBeNull();
    expect((await get(h.sidecar.port, '/health')).body).toMatchObject({ checks: { hermesVersion: { reported: '1.2.0' }, routes: { probed: false } } });
    await until(() => compatibility(h!.sidecar.ctx)?.routes.at != null, 'the 1.2.0 probes', 8_000);
    expect(featureRoutesOk(h.sidecar.ctx, 'chat')).toBe(true);
    c.close();
  }, 15_000);

  it('reads Hermes no more once the sidecar stopped, when its startup read was still out', async () => {
    // The server's startup read gets no answer before the sidecar is told to stop
    h = await startHarness({ seed: (fake) => { fake.delayNext('GET', '/health', 6_000); } });
    await until(() => healthReads(h!.fake) === 1, 'the server\'s startup read');
    await h.sidecar.close();
    // Close stopped waiting for that read and closed the Hermes client; give a late start every chance
    await sleep(1_500);
    expect(healthReads(h.fake)).toBe(1);
    expect(compatibility(h.sidecar.ctx)).toBeNull();
  }, 15_000);
});
