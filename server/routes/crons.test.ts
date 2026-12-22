import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

describe('cron routes', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function buildApp() {
    const invokeGatewayTool = vi.fn(async () => ({ ok: true }));
    const gatewayRpcCall = vi.fn(async (): Promise<unknown> => ({ ok: true }));
    const tempHome = await fs.mkdtemp(join(os.tmpdir(), 'nerve-crons-test-'));

    vi.doMock('../lib/gateway-client.js', () => ({
      invokeGatewayTool,
    }));

    const { GatewayRpcResponseError } = await vi.importActual<typeof import('../lib/gateway-rpc.js')>('../lib/gateway-rpc.js');
    vi.doMock('../lib/gateway-rpc.js', () => ({
      gatewayRpcCall,
      GatewayRpcResponseError,
    }));

    vi.doMock('../lib/config.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../lib/config.js')>();
      return {
        ...actual,
        config: {
          ...actual.config,
          home: tempHome,
        },
      };
    });

    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    const mod = await import('./crons.js');
    const app = new Hono();
    app.route('/', mod.default);
    return { app, invokeGatewayTool, gatewayRpcCall, GatewayRpcResponseError, tempHome };
  }

  it('derives agentId from sessionKey when creating a cron', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        job: {
          sessionTarget: 'isolated',
          sessionKey: 'agent:reviewer:main',
          payload: { kind: 'agentTurn', message: 'summarize inbox' },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.add', {
      agentId: 'reviewer',
      payload: { kind: 'agentTurn', message: 'summarize inbox' },
      sessionKey: 'agent:reviewer:main',
      sessionTarget: 'isolated',
    });
  });

  it('derives agentId from sessionKey when updating a cron', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patch: {
          sessionTarget: 'main',
          sessionKey: 'agent:ops:main',
          payload: { kind: 'systemEvent', text: 'Reminder: deploy window opens in 10 minutes.' },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.update', {
      id: 'job-123',
      patch: {
        agentId: 'ops',
        payload: { kind: 'systemEvent', text: 'Reminder: deploy window opens in 10 minutes.' },
        sessionKey: 'agent:ops:main',
        sessionTarget: 'main',
      },
    });
  });

  it('runs isolated agentTurn jobs through cron.run, never through sessions_spawn', async () => {
    const { app, invokeGatewayTool, gatewayRpcCall, tempHome } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.get') {
        return {
          id: 'job-123',
          agentId: 'linus',
          sessionKey: 'agent:linus:main',
          name: 'test cron',
          sessionTarget: 'isolated',
          payload: {
            kind: 'agentTurn',
            message: 'say hello',
            model: 'anthropic/claude-opus-4-6',
            thinking: 'medium',
          },
        };
      }
      if (method === 'cron.run') return { ok: true, enqueued: true, runId: 'run-1' };
      return { ok: true };
    });
    invokeGatewayTool.mockResolvedValue({ details: { status: 'accepted' } });

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });
    const data = await res.json() as { ok: boolean; result: { runId?: string } };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.result.runId).toBe('run-1');
    // The gateway scheduler runs the job with its own timeout, tools and history.
    // No waitTimeoutMs: the gateway acknowledges once the run is enqueued.
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.run', { id: 'job-123', mode: 'force' }, 60000);
    // A spawned child would lose exec and the job's tool policy (the /tools/invoke path).
    expect(invokeGatewayTool).not.toHaveBeenCalled();
    // The old manual-run ledger is read-only now: a run adds no entry to it.
    await expect(fs.access(join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs', 'job-123.jsonl'))).rejects.toThrow();
  });

  it('does not look the job up before a manual run', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({ ok: true, enqueued: true, runId: 'run-1' });

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledTimes(1);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.run', { id: 'job-123', mode: 'force' }, 60000);
  });

  it('reports a Run the gateway skipped as ran: false with its reason', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({ ok: true, ran: false, reason: 'already-running' });

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });
    const data = await res.json() as { ok: boolean; ran?: boolean; reason?: string; result: { ran?: boolean } };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.ran).toBe(false);
    expect(data.reason).toBe('already-running');
    expect(data.result.ran).toBe(false);
  });

  it('leaves ran off the response when the gateway enqueued the run', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({ ok: true, enqueued: true, runId: 'run-1' });

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });
    const data = await res.json() as Record<string, unknown>;

    expect(data.ok).toBe(true);
    expect('ran' in data).toBe(false);
    expect('reason' in data).toBe(false);
  });

  it('surfaces a cron.run failure as a 502', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockRejectedValue(new Error('unknown cron job id: job-123'));

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });
    const data = await res.json() as { ok: boolean; error: string };

    expect(res.status).toBe(502);
    expect(data.ok).toBe(false);
    expect(data.error).toBe('unknown cron job id: job-123');
  });

  it('reads through a local boundary, retaining an early failure and checking the head', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    const rows = Array.from({ length: 12 }, (_, index) => ({
      jobId: 'job-123', ts: 12 - index, runId: String(index), status: index === 11 ? 'error' : 'ok',
    }));
    const first = { entries: rows.slice(0, 10), hasMore: true, nextOffset: 10, total: 12 };
    gatewayRpcCall.mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ entries: rows.slice(10), hasMore: false, total: 12 })
      .mockResolvedValueOnce(first);
    const response = await app.request('/api/crons/job-123/runs', { headers: { 'X-Nerve-Run-Since': '1' } });
    expect(await response.json()).toMatchObject({ ok: true, result: { partial: false, entries: rows } });
    expect(gatewayRpcCall).toHaveBeenCalledTimes(3);
    expect(gatewayRpcCall).toHaveBeenNthCalledWith(2, 'cron.runs', { id: 'job-123', limit: 100, offset: 10 }, expect.any(Number));
  });

  it('says a window was interrupted when a later page fails, and keeps what it read', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    const first = { entries: [{ ts: 12, status: 'ok' }], hasMore: true, nextOffset: 1, total: 2 };
    gatewayRpcCall.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('gateway closed'));
    const read = () => app.request('/api/crons/job-123/runs', { headers: { 'X-Nerve-Run-Since': '1' } });
    expect(await (await read()).json()).toMatchObject({ result: { interrupted: true, partial: true, entries: [{ ts: 12 }] } });
    gatewayRpcCall.mockResolvedValueOnce({ entries: [{ ts: 12, status: 'ok' }], hasMore: false, total: 1 });
    expect((await (await read()).json()).result).not.toHaveProperty('interrupted');
  });

  it('answers with what it read when the gateway takes longer than the budget, connecting included', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValueOnce({ entries: [{ ts: 12, status: 'ok' }], hasMore: true, nextOffset: 1, total: 2 })
      .mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const response = app.request('/api/crons/job-123/runs', { headers: { 'X-Nerve-Run-Since': '1' } });
      await vi.waitFor(() => expect(gatewayRpcCall).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await (await response).json()).toMatchObject({ ok: true, result: { interrupted: true, entries: [{ ts: 12 }] } });
      expect(gatewayRpcCall).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves good manual receipts around corrupt lines without duplicate starts', async () => {
    const { app, gatewayRpcCall, tempHome } = await buildApp();
    gatewayRpcCall.mockResolvedValueOnce({ entries: [], hasMore: false });
    const dir = join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'job-123.jsonl'), '{"ts":2}\nbad\n{"ts":1}\n{"ts":2}');
    const response = await app.request('/api/crons/job-123/runs');
    expect(await response.json()).toMatchObject({
      result: { partial: true, total: 2, entries: [{ ts: 2, manual: true }, { ts: 1, manual: true }] },
    });
  });

  it('merges manual run history entries into cron runs', async () => {
    const { app, gatewayRpcCall, tempHome } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.runs') {
        return {
          entries: [{
            ts: 1000,
            status: 'ok',
            summary: 'Gateway entry',
            durationMs: 500,
          }],
          total: 1,
        };
      }
      return { ok: true };
    });
    await fs.mkdir(join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs'), { recursive: true });
    await fs.writeFile(
      join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs', 'job-123.jsonl'),
      '{"ts":2000,"jobId":"job-123","action":"spawned","status":"ok","summary":"Manual run started in a separate cron session.","runAtMs":2000,"manual":true}\n',
      'utf8',
    );

    const res = await app.request('/api/crons/job-123/runs');
    const data = await res.json() as {
      ok: boolean;
      result: { entries: Array<{ summary?: string; ts?: number }> };
    };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.result.entries).toHaveLength(2);
    expect(data.result.entries[0]?.summary).toBe('Manual run started in a separate cron session.');
    expect(data.result.entries[1]?.summary).toBe('Gateway entry');
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.runs', { id: 'job-123', limit: 100 }, expect.any(Number));
  });

  it('lists jobs through cron.list and merges manual last-run timestamps into state', async () => {
    const { app, gatewayRpcCall, tempHome } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.list') {
        return {
          jobs: [{
            id: 'job-123',
            agentId: 'main',
            sessionKey: 'agent:main:main',
            name: 'test cron',
            enabled: true,
            schedule: { kind: 'every', everyMs: 300000 },
            sessionTarget: 'isolated',
            payload: { kind: 'agentTurn', message: 'say hello' },
            state: {},
          }],
          total: 1,
          hasMore: false,
        };
      }
      return { ok: true };
    });
    await fs.mkdir(join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs'), { recursive: true });
    await fs.writeFile(
      join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs', 'job-123.jsonl'),
      '{"ts":2000,"jobId":"job-123","action":"spawned","status":"ok","summary":"Manual run started in a separate cron session.","runAtMs":2000,"manual":true}\n',
      'utf8',
    );

    const res = await app.request('/api/crons');
    const data = await res.json() as {
      ok: boolean;
      result: { jobs?: Array<{ state?: { lastRunAtMs?: number } }>; total?: number };
    };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.list', { includeDisabled: true }, undefined);
    expect(data.result.jobs?.[0]?.state).toMatchObject({ lastRunAtMs: 2000, schedulerLastRunAtMs: 0, lastManualAtMs: 2000 });
    expect(data.result.total).toBe(1);
  });

  it('toggles a cron through cron.update', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.update', {
      id: 'job-123',
      patch: { enabled: false },
    });
  });

  it.each([
    ['an empty body', ''],
    ['a missing enabled flag', JSON.stringify({})],
    ['a non-boolean enabled flag', JSON.stringify({ enabled: 'false' })],
  ])('refuses a toggle with %s instead of silently enabling the job', async (_label, body) => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

    expect(res.status).toBe(400);
    expect(gatewayRpcCall).not.toHaveBeenCalled();
  });

  it('keeps a bare-array cron.list decodable when duplicate ids mark it partial', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.list') return [{ id: 'job-1' }, { id: 'job-1' }, { id: 'job-2' }];
      return { ok: true };
    });

    const res = await app.request('/api/crons');
    const data = await res.json() as { ok: boolean; result: { jobs: Array<{ id: string }>; partial?: boolean } };

    expect(res.status).toBe(200);
    expect(data.result.jobs.map((job) => job.id)).toEqual(['job-1', 'job-2']);
    expect(data.result.partial).toBe(true);
  });

  const patchJob = (app: Awaited<ReturnType<typeof buildApp>>['app'], body: Record<string, unknown>) => app.request('/api/crons/job-123', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('passes on parts of a job, and what clears one, with the revision they were made from', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    const patch = { displayName: 'Daily digest', payload: { kind: 'agentTurn', model: null }, delivery: { mode: 'announce', target: null, channel: 'telegram', to: null } };
    expect((await patchJob(app, { patch, expectedConfigRevision: 'r1' })).status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledExactlyOnceWith('cron.update', { id: 'job-123', patch, expectedConfigRevision: 'r1' });
  });

  it('answers 409 with the job as it is now when somebody changed it meanwhile', async () => {
    const { app, gatewayRpcCall, GatewayRpcResponseError } = await buildApp();
    const refusal = new GatewayRpcResponseError('words that may change', { details: { code: 'CRON_JOB_CHANGED' } });
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.update') throw refusal;
      return { id: 'job-123', name: 'Theirs', configRevision: 'r2' };
    });
    const res = await patchJob(app, { patch: { name: 'Mine' }, expectedConfigRevision: 'r1' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, code: 'cron_changed', error: 'This job was changed since you opened it.', job: { id: 'job-123', name: 'Theirs', configRevision: 'r2' } });

    // Without the job, for example because it was deleted since, the reason still arrives.
    gatewayRpcCall.mockImplementation(async (method: string) => { throw method === 'cron.update' ? refusal : new Error('gone'); });
    const gone = await patchJob(app, { patch: { name: 'Mine' }, expectedConfigRevision: 'r1' });
    expect(gone.status).toBe(409);
    expect(await gone.json()).toEqual({ ok: false, code: 'cron_changed', error: 'This job was changed since you opened it.' });

    // Any other refusal is passed on as before.
    gatewayRpcCall.mockRejectedValue(new GatewayRpcResponseError('invalid time zone'));
    const refused = await patchJob(app, { patch: { name: 'Mine' } });
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ ok: false, error: 'invalid time zone' });
  });

  it('refuses an empty job name, which the gateway would reject', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { name: '' } }),
    });

    expect(res.status).toBe(400);
    expect(gatewayRpcCall).not.toHaveBeenCalled();
  });

  it('deletes a cron through cron.remove', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.remove', { id: 'job-123' });
  });

  it('runs non-isolated jobs through cron.run too', async () => {
    const { app, invokeGatewayTool, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockResolvedValue({ ok: true, ran: true });

    const res = await app.request('/api/crons/job-123/run', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.run', { id: 'job-123', mode: 'force' }, 60000);
    expect(invokeGatewayTool).not.toHaveBeenCalled();
  });

  it('falls back to manual history when gateway runs lookup fails', async () => {
    const { app, gatewayRpcCall, tempHome } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string) => {
      if (method === 'cron.runs') {
        throw new Error('gateway unavailable');
      }
      return { ok: true };
    });
    await fs.mkdir(join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs'), { recursive: true });
    await fs.writeFile(
      join(tempHome, '.openclaw', 'cron', 'nerve-manual-runs', 'job-123.jsonl'),
      '{"ts":2000,"jobId":"job-123","action":"spawned","status":"ok","summary":"Manual run started in a separate cron session.","runAtMs":2000,"manual":true}\n',
      'utf8',
    );

    const res = await app.request('/api/crons/job-123/runs');
    const data = await res.json() as {
      ok: boolean;
      result: { entries: Array<{ summary?: string; ts?: number }> };
    };

    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.result.entries).toHaveLength(1);
    expect(data.result.entries[0]?.summary).toBe('Manual run started in a separate cron session.');
  });

  it('surfaces gateway RPC failures as a 502 on list', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockRejectedValueOnce(new Error('Gateway connection not ready'));

    const res = await app.request('/api/crons');
    const data = await res.json() as { ok: boolean; error: string };

    expect(res.status).toBe(502);
    expect(data.ok).toBe(false);
    expect(data.error).toBe('Gateway connection not ready');
  });

  it('follows nextOffset when cron.list has more pages', async () => {
    const { app, gatewayRpcCall } = await buildApp();
    gatewayRpcCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'cron.list' && params.offset === undefined) {
        return { jobs: [{ id: 'job-1' }], total: 2, hasMore: true, nextOffset: 1 };
      }
      if (method === 'cron.list' && params.offset === 1) {
        return { jobs: [{ id: 'job-2' }], total: 2, hasMore: false, nextOffset: null };
      }
      return { ok: true };
    });

    const res = await app.request('/api/crons');
    const data = await res.json() as { ok: boolean; result: { jobs: Array<{ id: string }>; hasMore: boolean } };

    expect(res.status).toBe(200);
    expect(data.result.jobs.map((job) => job.id)).toEqual(['job-1', 'job-2']);
    expect(data.result.hasMore).toBe(false);
    expect(gatewayRpcCall).toHaveBeenCalledWith('cron.list', { includeDisabled: true, limit: 200, offset: 1 }, undefined);
  });

  it.each([
    ['cut by the gateway', [{ jobs: [{ id: 'a' }], total: 1, hasMore: false, truncated: true }]],
    ['shifted by a job removed between pages', [
      { jobs: [{ id: 'a' }], total: 3, hasMore: true, nextOffset: 1 }, { jobs: [{ id: 'c' }], total: 2, hasMore: false },
    ]],
  ])('marks a list %s as partial', async (_, pages) => {
    const { app, gatewayRpcCall } = await buildApp();
    for (const page of pages) gatewayRpcCall.mockResolvedValueOnce(page);
    expect(await (await app.request('/api/crons')).json()).toMatchObject({ ok: true, result: { partial: true } });
  });

  it('rejects legacy flat fields on create with a 400 instead of forwarding them', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        job: {
          sessionTarget: 'isolated',
          model: 'openai/gpt-6-sol',
          payload: { kind: 'agentTurn', message: 'summarize inbox' },
        },
      }),
    });
    const data = await res.json() as { ok: boolean; error: string };

    expect(res.status).toBe(400);
    expect(data.error).toContain('model');
    expect(gatewayRpcCall).not.toHaveBeenCalled();
  });

  it('rejects legacy flat fields on update with a 400 instead of forwarding them', async () => {
    const { app, gatewayRpcCall } = await buildApp();

    const res = await app.request('/api/crons/job-123', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { prompt: 'new prompt', notify: true } }),
    });
    const data = await res.json() as { ok: boolean; error: string };

    expect(res.status).toBe(400);
    expect(data.error).toContain('prompt');
    expect(data.error).toContain('notify');
    expect(gatewayRpcCall).not.toHaveBeenCalled();
  });
});
