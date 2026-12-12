/**
 * Nerve's Crons tab end to end, short of the browser: Nerve's own cron routes
 * (server/routes/crons.ts) with its real gateway RPC client (server/lib/gateway-rpc.ts, a real
 * ed25519 device block from server/lib/device-identity.ts with its identity in a temp
 * NERVE_DATA_DIR), connected to the sidecar, which drives the fake Hermes. Only Nerve's config
 * module is mocked, to point it at the sidecar, and its rate limiter, which needs a real socket.
 *
 * The requests are the ones Nerve's tab makes (src/features/workspace/hooks/useCrons.ts) with the
 * bodies its dialog builds (src/features/workspace/tabs/CronDialog.tsx), and the answers are read
 * the way the tab reads them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../server/lib/config.js', () => ({
  config: { gatewayUrl: 'http://127.0.0.1:1', gatewayToken: '', home: '', port: 3999, publicOrigin: '' },
}));
vi.mock('../../../../server/middleware/rate-limit.js', () => ({
  rateLimitGeneral: (_c: unknown, next: () => Promise<void>) => next(),
}));

import { Hono } from 'hono';
import { normalizeCronJob } from '@/features/workspace/hooks/useCrons';
import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeGatewayRpc } from '../../../../server/lib/gateway-rpc.js';
import cronRoutes from '../../../../server/routes/crons.js';
import { capturedJob, fakeJobs } from '../fake-hermes/jobs.js';
import { makeTempDir, removeDir, startHarness, TEST_TOKEN, type Harness } from '../helpers/harness.js';

let h: Harness;
let dataDir = '';
let pausedId = '';
const app = new Hono();
app.route('/', cronRoutes);

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await app.request(url, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, data: await res.json() as Record<string, unknown> };
}

type Listed = { ok: boolean; result: { jobs: Array<Record<string, unknown>> } };

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dataDir = await makeTempDir('nerve-data');
  process.env.NERVE_DATA_DIR = dataDir;
  h = await startHarness({
    seed: (fake) => {
      fakeJobs(fake).seed(capturedJob('hs-03-jobs-get-after-run.json'));
      pausedId = fakeJobs(fake).seed({ ...capturedJob('hs-03-jobs-pause.json'), id: 'dddddddddddd', name: 'Paused one' }).id;
    },
  });
  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string; home: string };
  mutable.gatewayUrl = `http://127.0.0.1:${h.sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  mutable.home = dataDir;
});

afterAll(async () => {
  closeGatewayRpc({ permanent: true });
  await h?.close();
  await removeDir(dataDir);
  delete process.env.NERVE_DATA_DIR;
});

describe('Nerve\'s Crons tab on Hermes', () => {
  it('lists Hermes\' jobs, disabled ones too, as the tab shows them', async () => {
    const { status, data } = await call('GET', '/api/crons');
    expect(status).toBe(200);
    const jobs = (data as unknown as Listed).result.jobs.map(normalizeCronJob);
    expect(jobs.map((j) => [j.id, j.enabled])).toEqual([['07ef41b0e7f1', true], [pausedId, false]]);
    expect(jobs[0]).toMatchObject({
      name: 'hsr0-cron-expr-renamed', scheduleKind: 'cron', schedule: '30 8 * * 1-5', payloadKind: 'agentTurn', sessionTarget: 'isolated',
      lastStatus: 'ok', lastRun: '2026-12-09T21:41:00.150Z', nextRun: '2026-12-10T08:30:00.000Z',
    });
  });

  it('creates a job from the dialog, edits it, and leaves the rest of the job alone', async () => {
    const created = await call('POST', '/api/crons', {
      job: {
        schedule: { kind: 'every', everyMs: 1_800_000 },
        payload: { kind: 'agentTurn', message: 'Tidy the inbox.' },
        sessionTarget: 'isolated',
        delivery: { mode: 'none' },
        enabled: true,
        sessionKey: 'agent:main:main',
        name: 'Inbox tidy',
      },
    });
    expect(created).toMatchObject({ status: 200, data: { ok: true, result: { name: 'Inbox tidy', enabled: true } } });
    const id = (created.data.result as { id: string }).id;
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ name: 'Inbox tidy', prompt: 'Tidy the inbox.', schedule: { kind: 'interval', minutes: 30 }, deliver: 'local' });

    // The dialog's Save on an edit: the whole job, with the new prompt
    const listed = normalizeCronJob(((await call('GET', '/api/crons')).data as unknown as Listed).result.jobs.find((j) => j.id === id)!);
    const patchesBefore = h.fake.requests.filter((r) => r.method === 'PATCH').length;
    const edited = await call('PATCH', `/api/crons/${id}`, {
      patch: {
        schedule: { kind: 'every', everyMs: listed.everyMs },
        payload: { kind: 'agentTurn', message: 'Tidy the inbox and archive old threads.' },
        sessionTarget: 'isolated',
        delivery: { mode: 'none' },
        enabled: listed.enabled,
        ...(listed.agentId ? { agentId: listed.agentId } : {}),
        name: listed.name,
      },
    });
    expect(edited).toMatchObject({ status: 200, data: { ok: true } });
    const patches = h.fake.requests.filter((r) => r.method === 'PATCH');
    expect(patches.length).toBe(patchesBefore + 1);
    expect(patches.at(-1)!.body).toEqual({ prompt: 'Tidy the inbox and archive old threads.' });

    // The toggle, then Delete
    expect(await call('POST', `/api/crons/${id}/toggle`, { enabled: false })).toMatchObject({ status: 200, data: { ok: true } });
    expect(fakeJobs(h.fake).jobs.get(id)).toMatchObject({ enabled: false, state: 'paused' });
    expect(await call('DELETE', `/api/crons/${id}`)).toMatchObject({ status: 200, data: { ok: true, result: { ok: true, removed: true } } });
    expect(fakeJobs(h.fake).jobs.has(id)).toBe(false);
  });

  it('refuses what Hermes cannot do with a message the tab shows', async () => {
    const event = await call('POST', '/api/crons', {
      job: { schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'systemEvent', text: 'Standup' }, sessionTarget: 'main', delivery: { mode: 'none' }, enabled: true, sessionKey: 'agent:main:main', name: 'Standup' },
    });
    expect(event).toMatchObject({ status: 502, data: { ok: false, error: expect.stringMatching(/payload\.kind "systemEvent" has no Hermes equivalent/) } });
    const paused = await call('POST', `/api/crons/${pausedId}/run`);
    expect(paused).toMatchObject({ status: 502, data: { ok: false, error: expect.stringMatching(/^This job is paused/) } });
    expect(fakeJobs(h.fake).jobs.get(pausedId)).toMatchObject({ enabled: false });
  });

  it('runs a job now and shows its history', async () => {
    const run = await call('POST', '/api/crons/07ef41b0e7f1/run');
    expect(run).toMatchObject({ status: 200, data: { ok: true, result: { ok: true, enqueued: true } } });
    expect(run.data.ran).toBeUndefined();
    // Hermes' ticker runs it; its session carries the job's name
    fakeJobs(h.fake).finishRun('07ef41b0e7f1', { sessionId: 'local-nerve-run' });
    const history = await call('GET', '/api/crons/07ef41b0e7f1/runs');
    const entries = (history.data.result as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries[0]).toMatchObject({ jobId: '07ef41b0e7f1', status: 'ok', sessionId: 'local-nerve-run', sessionKey: 'agent:hermes:cron:jobs:run:local-nerve-run' });
  });
});
