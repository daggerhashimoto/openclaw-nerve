/**
 * Attention API Routes
 *
 * POST /api/attention/summaries  { sessionKeys: string[] }
 *   -> { summaries: { [sessionKey]: { status: 'ready' | 'pending' | 'error' | 'empty', text?, updatedAt?,
 *        lastSpeaker?: 'operator' | 'agent', lastAt?, judged?: boolean, ask? } } }
 *
 * "What happened" for the board's cards and Today's chats, who spoke last, and the question the
 * agent's newest message puts to the operator (`ask`), judged with the summary. Cached
 * answers are cheap; a thread with new messages comes back `pending` while it is summarized in
 * the background, so the client polls.
 * See {@link createAttentionSummaries}.
 *
 * POST /api/attention/day-summary  { facts: DayFacts }
 *   -> { summary: { status: 'ready' | 'pending' | 'error', text?, updatedAt? } }
 *
 * The Today digest's paragraph, from the day's compact facts the client sends (bounded here).
 * Same facts, same text; new facts are written in the background at most every ten minutes.
 * See {@link createDaySummary}.
 *
 * GET /api/attention/activity?start=<the working day's start, ms>
 *   -> { agents: { agentId, hours: number[24], coveredFrom: number | null }[] }
 *
 * The facade's data: per agent, how many assistant and tool transcript entries fall in each
 * of the 24 hours from `start`. The page sends the start of the operator's working day (04:00
 * local, or 04:00 yesterday before that), which only the browser knows. `coveredFrom` (ms) is set when a transcript was cut off or could
 * not be read, and says the hours before it are unknown. Counts only, never message content.
 * See {@link createAttentionActivity}.
 *
 * GET /api/attention/later
 *   -> { later: { key, wake: 'time' | 'change', until?, stamp?, parkedAt }[] }
 * POST /api/attention/later  { key, wake: 'time' | 'change', until?, stamp? }
 *   -> { entry }
 * DELETE /api/attention/later?key=<item key>
 *   -> { ok: true, removed: boolean }
 *
 * Items the operator parked with Later, kept here so a Later set on the phone also holds at the
 * desk. A time entry needs `until` in the future; a change entry may carry `stamp`, the item's
 * newest activity when it was parked. DELETE brings an item back: its entry wakes now. A woken
 * entry is still listed for three days, then entries expire on their own.
 * See {@link createAttentionLater}.
 *
 * GET /api/attention/seen
 *   -> { seen: string[] }
 * POST /api/attention/seen  { keys: string[] }
 *   -> { ok: true }
 *
 * The board items the operator marked seen, kept here beside Later so a failure marked seen on the
 * phone also leaves Failing at the desk. `seen` lists the keys oldest first; POST adds up to 500
 * keys at once (a key marked again becomes the newest), and the newest 500 are kept. Nothing
 * un-sees a key.
 * See {@link createAttentionSeen}.
 * @module
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { gatewayRpcCall } from '../lib/gateway-rpc.js';
import { gatewayLacks, gatewayUnsupportedRead } from '../lib/gateway-support.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import {
  createAttentionSummaries,
  defaultSummariesPath,
  type AttentionSummaries,
} from '../lib/attention-summaries.js';
import { createAttentionActivity, type AttentionActivity } from '../lib/attention-activity.js';
import {
  createDaySummary,
  defaultDaySummaryPath,
  type DaySummary,
} from '../lib/attention-day-summary.js';
import {
  createAttentionLater,
  defaultLaterPath,
  LATER_MAX_AHEAD_MS,
  type AttentionLater,
} from '../lib/attention-later.js';
import {
  createAttentionSeen,
  defaultSeenPath,
  SEEN_MAX_KEYS,
  type AttentionSeen,
} from '../lib/attention-seen.js';

/** Keys answered per request: every chat Today lists, plus the open rows. */
export const MAX_SUMMARY_KEYS = 50;

const bodySchema = z.object({
  sessionKeys: z.array(z.string().trim().min(1).max(512)).max(80),
});

const line = z.string().trim().max(300);
const count = z.number().int().min(0).max(1_000_000);
const factsSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tz: z.string().trim().max(64).optional(),
  counts: z.object({
    sessions: count,
    done: count,
    merged: count,
    // Older pages still send it; successful cron runs are left out of the paragraph.
    cronOk: count.optional(),
    cronFailed: count,
  }),
  waiting: z.array(line).max(40).optional(),
  failing: z.array(line).max(40).optional(),
  done: z.array(line).max(60),
  chats: z.array(line).max(60),
  missing: z.array(z.string().trim().max(40)).max(8),
});
const dayBodySchema = z.object({ facts: factsSchema });

const laterKey = z.string().trim().min(1).max(1024);
const laterSchema = z.discriminatedUnion('wake', [
  z.object({ key: laterKey, wake: z.literal('time'), until: z.number().int().positive() }),
  z.object({ key: laterKey, wake: z.literal('change'), stamp: z.number().int().nonnegative().optional() }),
]);

const seenSchema = z.object({ keys: z.array(z.string().trim().min(1).max(1024)).min(1).max(SEEN_MAX_KEYS) });

let service: AttentionSummaries | null = null;
let daySummary: DaySummary | null = null;
let activity: AttentionActivity | null = null;
let later: AttentionLater | null = null;
let seen: AttentionSeen | null = null;

function getService(): AttentionSummaries {
  service ??= createAttentionSummaries({
    rpc: gatewayRpcCall,
    filePath: defaultSummariesPath(),
    model: () => process.env.NERVE_ATTENTION_SUMMARY_MODEL,
  });
  return service;
}

function getDaySummary(): DaySummary {
  daySummary ??= createDaySummary({
    rpc: gatewayRpcCall,
    filePath: defaultDaySummaryPath(),
    model: () => process.env.NERVE_ATTENTION_SUMMARY_MODEL,
  });
  return daySummary;
}

function getLater(): AttentionLater {
  later ??= createAttentionLater({ filePath: defaultLaterPath() });
  return later;
}

function getSeen(): AttentionSeen {
  seen ??= createAttentionSeen({ filePath: defaultSeenPath() });
  return seen;
}

function getActivity(): AttentionActivity {
  activity ??= createAttentionActivity({ rpc: gatewayRpcCall });
  return activity;
}

/** Resolves once background summaries and their writes have finished (tests). */
export async function whenSummariesIdle(): Promise<void> {
  await Promise.all([service?.whenIdle(), daySummary?.whenIdle(), later?.whenIdle(), seen?.whenIdle()]);
}

const app = new Hono();

app.post('/api/attention/summaries', rateLimitGeneral, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Expected { sessionKeys: string[] }' }, 400);
  const keys = [...new Set(parsed.data.sessionKeys)].slice(0, MAX_SUMMARY_KEYS);
  // Summaries are written by an agent turn; a gateway that does not offer `agent` has none.
  if (await gatewayLacks('agent')) return gatewayUnsupportedRead(c, 'agent', { summaries: {} });
  const summaries = await getService().get(keys);
  return c.json({ summaries });
});

app.post('/api/attention/day-summary', rateLimitGeneral, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = dayBodySchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Expected { facts }' }, 400);
  if (await gatewayLacks('agent')) return gatewayUnsupportedRead(c, 'agent');
  const summary = await getDaySummary().get(parsed.data.facts);
  return c.json({ summary });
});

app.get('/api/attention/activity', rateLimitGeneral, async (c) => {
  const start = Number(c.req.query('start'));
  if (!Number.isFinite(start) || start <= 0) {
    return c.json({ error: 'Expected ?start=<the working day start in ms>' }, 400);
  }
  try {
    return c.json(await getActivity().get(start));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Could not list sessions' }, 502);
  }
});

app.get('/api/attention/later', rateLimitGeneral, async (c) => {
  return c.json({ later: await getLater().list() });
});

app.post('/api/attention/later', rateLimitGeneral, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = laterSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "Expected { key, wake: 'time', until } or { key, wake: 'change', stamp? }" }, 400);
  const request = parsed.data;
  if (request.wake === 'time') {
    const now = Date.now();
    if (request.until <= now) return c.json({ error: 'until must be in the future' }, 400);
    if (request.until > now + LATER_MAX_AHEAD_MS) return c.json({ error: 'until must be within a week' }, 400);
  }
  try {
    return c.json({ entry: await getLater().park(request) });
  } catch (err) {
    console.error('[attention-later] could not save entry:', err);
    return c.json({ error: 'Could not save later entry' }, 500);
  }
});

app.delete('/api/attention/later', rateLimitGeneral, async (c) => {
  const key = laterKey.safeParse(c.req.query('key'));
  if (!key.success) return c.json({ error: 'Expected ?key=<item key>' }, 400);
  try {
    return c.json({ ok: true, removed: await getLater().remove(key.data) });
  } catch (err) {
    console.error('[attention-later] could not remove entry:', err);
    return c.json({ error: 'Could not save later entry' }, 500);
  }
});

app.get('/api/attention/seen', rateLimitGeneral, async (c) => {
  return c.json({ seen: await getSeen().list() });
});

app.post('/api/attention/seen', rateLimitGeneral, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = seenSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: `Expected { keys: string[] } with 1 to ${SEEN_MAX_KEYS} keys` }, 400);
  try {
    await getSeen().add(parsed.data.keys);
    return c.json({ ok: true });
  } catch (err) {
    console.error('[attention-seen] could not save keys:', err);
    return c.json({ error: 'Could not save seen keys' }, 500);
  }
});

export default app;
