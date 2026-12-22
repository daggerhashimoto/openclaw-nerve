/**
 * Cron API Routes — proxy to OpenClaw gateway
 *
 * GET    /api/crons            — List all cron jobs
 * POST   /api/crons            — Create a new cron job
 * PATCH  /api/crons/:id        — Update a cron job
 * DELETE /api/crons/:id        — Delete a cron job
 * POST   /api/crons/:id/toggle — Toggle enabled/disabled
 * POST   /api/crons/:id/run    — Run a cron job immediately
 * GET    /api/crons/:id/runs   — Get run history
 *
 * Cron management goes through the gateway's cron.* RPC methods over the
 * persistent WebSocket. The `cron` tool behind POST /tools/invoke needs a
 * trusted agent-run identity that plain HTTP callers cannot supply, so it
 * fails with "trusted operational run instance required".
 *
 * Run goes through cron.run for every job. The gateway enqueues the run and
 * executes it in the job's own scheduled context (its tools, timeout, agent
 * and run history), exactly like a timer run. cron.run answers once the run
 * is enqueued unless waitTimeoutMs is passed, which Nerve never does.
 */

import { Hono, type Context } from 'hono';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readCronReceipts } from '../lib/cron-receipts.js';
import { config } from '../lib/config.js';
import { GatewayRpcResponseError, gatewayRpcCall } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const scheduleSchema = z.union([
  z.object({ kind: z.literal('at'), at: z.string() }),
  z.object({ kind: z.literal('every'), everyMs: z.number(), anchorMs: z.number().optional() }),
  z.object({ kind: z.literal('cron'), expr: z.string(), tz: z.string().optional(), staggerMs: z.number().int().min(0).optional() }),
]);

const payloadSchema = z.union([
  z.object({ kind: z.literal('systemEvent'), text: z.string() }),
  z.object({ kind: z.literal('agentTurn'), message: z.string(), model: z.string().optional(), thinking: z.string().optional(), timeoutSeconds: z.number().optional() }),
]);

const deliverySchema = z.object({
  mode: z.enum(['none', 'announce']).optional(),
  channel: z.string().optional(),
  to: z.string().optional(),
  bestEffort: z.boolean().optional(),
}).optional();

const sessionAgentIdSchema = z.string().max(200).optional();

const cronJobSchema = z.object({
  job: z.object({
    name: z.string().min(1).max(200).optional(),
    schedule: scheduleSchema.optional(),
    payload: payloadSchema.optional(),
    delivery: deliverySchema,
    sessionTarget: z.enum(['main', 'isolated']).optional(),
    sessionKey: z.string().max(200).optional(),
    agentId: sessionAgentIdSchema,
    enabled: z.boolean().optional(),
  }),
});

/** A change names the payload's kind and the fields that change. The gateway keeps the others, and null clears one. */
const payloadPatchSchema = z.union([
  z.object({ kind: z.literal('systemEvent'), text: z.string().min(1).optional() }),
  z.object({
    kind: z.literal('agentTurn'),
    message: z.string().min(1).optional(),
    model: z.string().nullable().optional(),
    thinking: z.string().nullable().optional(),
    timeoutSeconds: z.number().nullable().optional(),
  }),
]);

const deliveryPatchSchema = z.object({
  mode: z.enum(['none', 'announce']).optional(),
  target: z.null().optional(),
  channel: z.string().nullable().optional(),
  to: z.string().nullable().optional(),
  bestEffort: z.boolean().optional(),
});

const cronPatchSchema = z.object({
  expectedConfigRevision: z.string().min(1).max(200).optional(),
  patch: z.object({
    name: z.string().min(1).max(200).optional(),
    displayName: z.string().min(1).max(200).optional(),
    schedule: scheduleSchema.optional(),
    payload: payloadPatchSchema.optional(),
    delivery: deliveryPatchSchema.optional(),
    sessionTarget: z.enum(['main', 'isolated']).optional(),
    sessionKey: z.string().max(200).optional(),
    agentId: sessionAgentIdSchema,
    enabled: z.boolean().optional(),
  }),
});

const toggleCronSchema = z.object({
  enabled: z.boolean(),
});

/**
 * Flat fields the old cron tool moved into payload/delivery. cron.add and
 * cron.update validate a closed schema, so reject them up front with a 400
 * instead of letting zod strip them silently or the gateway answer 502.
 */
const LEGACY_FLAT_FIELDS = ['prompt', 'model', 'thinkingLevel', 'channel', 'notify'];

function legacyFlatFieldsError(fields: Record<string, unknown>): string | null {
  const present = LEGACY_FLAT_FIELDS.filter((field) => field in fields);
  if (present.length === 0) return null;
  return `Unsupported field(s): ${present.join(', ')}. Use payload (message, model, thinking) and delivery instead.`;
}

const app = new Hono();

const GATEWAY_RUN_TIMEOUT_MS = 60_000;

/** A cron.run answer that declined to start a run: { ok: true, ran: false, reason }. */
function isSkippedCronRun(result: unknown): result is { ran: false; reason?: unknown } {
  return typeof result === 'object' && result !== null && (result as { ran?: unknown }).ran === false;
}
const CRON_LIST_PAGE_LIMIT = 200;
const CRON_LIST_MAX_PAGES = 50;
/** Below Desk's own 15 s limit, so a slow gateway still gets the receipts read so far to it. */
const CRON_RUNS_BUDGET_MS = 12_000;
/**
 * Runs that earlier Nerve versions started as a spawned child session are
 * recorded in this ledger. The gateway has no history for them, so keep
 * reading the files, but nothing writes to them any more: manual runs now go
 * through cron.run and land in the gateway's own run history.
 */
const MANUAL_CRON_RUNS_DIR = join(config.home, '.openclaw', 'cron', 'nerve-manual-runs');

/**
 * A failed cron call: "not available on this gateway" when it does not take the method (200 for the
 * list and run history the page reads, 501 for a change the operator asked for), else the gateway's error.
 */
function cronFailure(c: Context, action: string, err: unknown) {
  const missing = unsupportedRequirement(err);
  if (missing) return action === 'list' || action === 'runs' ? gatewayUnsupportedRead(c, missing) : gatewayUnsupportedAction(c, missing);
  console.error(`[crons] ${action} error:`, (err as Error).message);
  return c.json({ ok: false, error: (err as Error).message }, 502);
}

function getCronJobsFromResult(result: unknown): Record<string, unknown>[] {
  const r = result as { jobs?: unknown; details?: { jobs?: unknown } };
  if (Array.isArray(r?.jobs)) return r.jobs as Record<string, unknown>[];
  if (Array.isArray(r?.details?.jobs)) return r.details.jobs as Record<string, unknown>[];
  return Array.isArray(result) ? result as Record<string, unknown>[] : [];
}

function getManualCronRunsFilePath(jobId: string): string {
  return join(MANUAL_CRON_RUNS_DIR, `${jobId}.jsonl`);
}

async function readManualCronRunEntries(jobId: string) {
  const entries: Record<string, unknown>[] = [];
  let partial = false;
  if (!jobId || /[\\/]/.test(jobId)) return { entries, partial: true };
  try {
    const raw = await fs.readFile(getManualCronRunsFilePath(jobId), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && !Array.isArray(row) && (!row.jobId || row.jobId === jobId)) entries.push(row);
        else partial = true;
      } catch {
        partial = true;
      }
    }
  } catch (error) {
    partial = (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return { entries, partial };
}

function sortCronRunEntries(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...entries].sort((a, b) => {
    const aTs = Number(a.ts || a.runAtMs || 0);
    const bTs = Number(b.ts || b.runAtMs || 0);
    return bTs - aTs;
  });
}

async function mergeManualRunStateIntoJobs(jobs: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  return Promise.all(jobs.map(async (job) => {
    const jobId = typeof job.id === 'string'
      ? job.id
      : typeof job.jobId === 'string'
        ? job.jobId
        : '';
    if (!jobId) return job;

    const latestManualEntry = sortCronRunEntries((await readManualCronRunEntries(jobId)).entries)[0];
    const latestManualTs = Number(latestManualEntry?.ts || latestManualEntry?.runAtMs || 0);
    if (!latestManualTs) return job;

    const state = ((job.state as Record<string, unknown> | undefined) ?? {});
    const gatewayLastRunTs = typeof state.lastRunAtMs === 'number' ? state.lastRunAtMs : 0;
    if (gatewayLastRunTs >= latestManualTs) return job;

    return {
      ...job,
      state: {
        ...state,
        // Keep the legacy list timestamp without assigning scheduler status to a manual spawn.
        schedulerLastRunAtMs: gatewayLastRunTs,
        lastManualAtMs: latestManualTs,
        lastRunAtMs: latestManualTs,
      },
    };
  }));
}

function replaceCronJobsInResult(result: unknown, jobs: Record<string, unknown>[]): unknown {
  const r = result as {
    jobs?: unknown;
    details?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
  };
  const syncContent = (nextResult: Record<string, unknown>) => {
    if (!Array.isArray(r?.content)) return nextResult;
    const nextContent = r.content.map((item) => {
      if (item?.type !== 'text' || typeof item.text !== 'string') return item;
      try {
        const parsed = JSON.parse(item.text) as Record<string, unknown>;
        if (!Array.isArray(parsed.jobs)) return item;
        return {
          ...item,
          text: JSON.stringify({ ...parsed, jobs }, null, 2),
        };
      } catch {
        return item;
      }
    });
    return {
      ...nextResult,
      content: nextContent,
    };
  };
  if (Array.isArray(r?.jobs)) {
    return syncContent({ ...r, jobs });
  }
  if (Array.isArray(r?.details?.jobs)) {
    return syncContent({
      ...r,
      details: {
        ...r.details,
        jobs,
      },
    });
  }
  if (Array.isArray(result)) {
    return jobs;
  }
  return result;
}

/**
 * List every cron job. cron.list returns at most 200 jobs per page and reports
 * hasMore/nextOffset beyond that, so follow the pages instead of dropping jobs.
 */
async function listAllCronJobs(timeoutMs?: number): Promise<{ result: unknown; jobs: Record<string, unknown>[] }> {
  const params = { includeDisabled: true };
  const first = await gatewayRpcCall('cron.list', params, timeoutMs);
  const jobs = [...getCronJobsFromResult(first)];
  let page = first as { hasMore?: unknown; nextOffset?: unknown } | null;
  let pages = 1;
  const total = (first as { total?: unknown } | null)?.total;
  const cut = (value: unknown) => {
    const read = value as { truncated?: unknown; partial?: unknown; total?: unknown } | null;
    return read?.truncated === true || read?.partial === true || read?.total !== total;
  };
  let incomplete = cut(first);
  while (page?.hasMore === true && typeof page.nextOffset === 'number' && pages < CRON_LIST_MAX_PAGES) {
    page = await gatewayRpcCall('cron.list', { ...params, limit: CRON_LIST_PAGE_LIMIT, offset: page.nextOffset }, timeoutMs) as typeof page;
    jobs.push(...getCronJobsFromResult(page));
    if (cut(page)) incomplete = true;
    pages += 1;
  }
  // A stopped or cut list must not certify complete receipt coverage, nor one whose total moved
  // between pages: a removed job shifts an unread one out. Offsets may also overlap while jobs
  // are added/removed; never count the same job twice.
  const seen = new Set<unknown>();
  const unique = jobs.filter(job => {
    const id = job.id ?? job.jobId;
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (page?.hasMore === true || unique.length !== jobs.length) incomplete = true;
  const result = pages > 1 || incomplete
    ? Array.isArray(first)
      ? {
          jobs: unique,
          hasMore: page?.hasMore === true,
          nextOffset: page?.nextOffset ?? null,
          ...(incomplete ? { partial: true } : {}),
        }
      : {
          ...(first as object),
          hasMore: page?.hasMore === true,
          nextOffset: page?.nextOffset ?? null,
          ...(incomplete ? { partial: true } : {}),
        }
    : first;
  return { result, jobs: unique };
}

function deriveAgentIdFromSessionKey(sessionKey?: string): string | undefined {
  if (!sessionKey) return undefined;
  const match = sessionKey.match(/^agent:([^:]+):/);
  return match?.[1];
}

function normalizeCronTarget<T extends { sessionKey?: string; agentId?: string }>(job: T): T {
  const agentId = deriveAgentIdFromSessionKey(job.sessionKey);
  if (!agentId) return job;
  return { ...job, agentId };
}

app.get('/api/crons', rateLimitGeneral, async (c) => {
  try {
    const { result, jobs } = await listAllCronJobs();
    const mergedJobs = jobs.length > 0 ? await mergeManualRunStateIntoJobs(jobs) : jobs;
    return c.json({ ok: true, result: replaceCronJobsInResult(result, mergedJobs) });
  } catch (err) {
    return cronFailure(c, 'list', err);
  }
});

app.post('/api/crons', rateLimitGeneral, async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const parsed = cronJobSchema.safeParse(raw);
  if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid body' }, 400);
  const legacyError = legacyFlatFieldsError((raw as { job: Record<string, unknown> }).job);
  if (legacyError) return c.json({ ok: false, error: legacyError }, 400);
  try {
    const body = parsed.data;
    const normalizedJob = normalizeCronTarget(body.job);
    const result = await gatewayRpcCall('cron.add', normalizedJob);
    return c.json({ ok: true, result });
  } catch (err) {
    return cronFailure(c, 'add', err);
  }
});

app.patch('/api/crons/:id', rateLimitGeneral, async (c) => {
  const id = c.req.param('id');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const parsed = cronPatchSchema.safeParse(raw);
  if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid body' }, 400);
  const legacyError = legacyFlatFieldsError((raw as { patch: Record<string, unknown> }).patch);
  if (legacyError) return c.json({ ok: false, error: legacyError }, 400);
  try {
    const { patch, expectedConfigRevision } = parsed.data;
    const result = await gatewayRpcCall('cron.update', {
      id, patch: normalizeCronTarget(patch), ...(expectedConfigRevision ? { expectedConfigRevision } : {}),
    });
    return c.json({ ok: true, result });
  } catch (err) {
    if (err instanceof GatewayRpcResponseError && err.reason === 'CRON_JOB_CHANGED') {
      // The job as it is now lets the page put the change on top of it, or ask.
      const job = await gatewayRpcCall('cron.get', { id }).catch(() => null);
      return c.json({ ok: false, code: 'cron_changed', error: 'This job was changed since you opened it.', ...(job ? { job } : {}) }, 409);
    }
    return cronFailure(c, 'update', err);
  }
});

app.delete('/api/crons/:id', rateLimitGeneral, async (c) => {
  const id = c.req.param('id');
  try {
    const result = await gatewayRpcCall('cron.remove', { id });
    return c.json({ ok: true, result });
  } catch (err) {
    return cronFailure(c, 'remove', err);
  }
});

app.post('/api/crons/:id/toggle', rateLimitGeneral, async (c) => {
  const id = c.req.param('id');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const parsed = toggleCronSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid body' }, 400);
  }
  try {
    const result = await gatewayRpcCall('cron.update', { id, patch: { enabled: parsed.data.enabled } });
    return c.json({ ok: true, result });
  } catch (err) {
    return cronFailure(c, 'toggle', err);
  }
});

app.post('/api/crons/:id/run', rateLimitGeneral, async (c) => {
  const id = c.req.param('id');
  try {
    // Every job runs through the scheduler. A sessions_spawn child of this
    // HTTP caller would have no exec (hard-denied on /tools/invoke) and would
    // skip the job's timeout, toolsAllow, scheduledToolPolicy and run history.
    const result = await gatewayRpcCall('cron.run', { id, mode: 'force' }, GATEWAY_RUN_TIMEOUT_MS);
    // The gateway answers { ok: true, ran: false, reason } when it declines to
    // start a run (for example reason 'already-running'). Surface that at the
    // top level so callers do not mistake a skipped Run for a started one.
    if (isSkippedCronRun(result)) {
      const reason = typeof result.reason === 'string' ? result.reason : undefined;
      return c.json({ ok: true, ran: false, reason, result });
    }
    return c.json({ ok: true, result });
  } catch (err) {
    return cronFailure(c, 'run', err);
  }
});

app.get('/api/crons/:id/runs', rateLimitGeneral, async (c) => {
  const id = c.req.param('id');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = c.req.header('X-Nerve-Run-Since');
    const since = start === undefined ? undefined : Number(start);
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || !start?.trim())) {
      return c.json({ ok: false, error: 'Invalid run window' }, 400);
    }
    c.header('Cache-Control', 'no-store');
    const deadline = Date.now() + CRON_RUNS_BUDGET_MS;
    // An RPC's own timeout starts once the gateway is connected, so it alone cannot keep this one.
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Run window expired')), CRON_RUNS_BUDGET_MS);
    });
    expired.catch(() => {});
    const manual = await readManualCronRunEntries(id);
    const { result, failure } = await readCronReceipts(id, since, (params) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || c.req.raw.signal.aborted) throw new Error('Run window expired');
      return Promise.race([gatewayRpcCall('cron.runs', params, remaining), expired]);
    }, manual.entries);
    if (manual.partial) {
      result.partial = true;
      result.gaps.push('manual history incomplete');
    }
    const missing = failure ? unsupportedRequirement(failure) : null;
    // No cron.runs on this gateway and no older manual runs to show: say so rather than "no runs"
    if (missing && result.entries.length === 0) return gatewayUnsupportedRead(c, missing, { result });
    // A gateway that failed part way can answer later; one without cron.runs cannot.
    return c.json({ ok: true, result: failure && !missing ? { ...result, interrupted: true } : result });
  } catch (err) {
    return cronFailure(c, 'runs', err);
  } finally {
    clearTimeout(timer);
  }
});

export default app;
