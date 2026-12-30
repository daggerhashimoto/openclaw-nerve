/**
 * Workboard API routes — Nerve's native view onto the OpenClaw Workboard plugin.
 *
 * The Workboard plugin keeps agent-owned cards in its own Gateway store. These
 * routes proxy that surface so the dashboard's unified view can read cards and
 * set, reassign, move or comment on them without a second local store:
 *
 * GET    /api/workboard/boards            — List boards
 * GET    /api/workboard/cards             — List cards (board, status, owner, limit, cursor paging)
 * GET    /api/workboard/stats             — Card statistics
 * POST   /api/workboard/cards             — Create a card
 * PATCH  /api/workboard/cards/:id         — Patch a card (title, notes, priority, labels, owner)
 * POST   /api/workboard/cards/:id/move    — Move a card to a status (and position on its board)
 * POST   /api/workboard/cards/:id/reassign— Set the card's owner agent
 * POST   /api/workboard/cards/:id/comment — Add a comment
 *
 * A Gateway without the plugin answers each route with the shared
 * `gateway_unsupported` body: 200 for reads, 501 for actions. A change the Gateway
 * refuses answers `gateway_refused` with its reason, a fault inside the Gateway
 * `gateway_error` (502) and no answer from it `gateway_unavailable` (504), so a
 * caller can tell a refusal from an outage.
 * @module
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
import { GatewayRpcResponseError, GatewayRpcTransportError } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import {
  commentWorkboardCard,
  createWorkboardCard,
  listWorkboardBoards,
  listWorkboardCards,
  moveWorkboardCard,
  reassignWorkboardCard,
  updateWorkboardCard,
  workboardStats,
  type WorkboardCard,
  type WorkboardCardCursor,
} from '../lib/workboard-client.js';

const app = new Hono();

const CARD_STATUSES = ['triage', 'backlog', 'todo', 'scheduled', 'ready', 'running', 'review', 'blocked', 'done'] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const cardStatus = z.enum(CARD_STATUSES);
const priority = z.enum(PRIORITIES);

/**
 * The refusals a caller may read, each with its status. The plugin answers a refusal and a fault of
 * its own store (a database error, a path) with the same `workboard_error` code, so only the words
 * tell them apart: text that is not listed here goes to the log, never to the caller. A fault can
 * carry its causes after " | ", which is why no pattern lets a "|" through.
 * Checked on OpenClaw 2026.12.17.
 */
const REFUSALS: ReadonlyArray<readonly [RegExp, 403 | 404 | 409 | 422]> = [
  [/^card not found: [^\n|]{1,200}$/, 404],
  [/^card dependencies are not done\.$/, 409],
  [/^card is scheduled for later\.$/, 409],
  [/^card is claimed by [^\n|]{1,200}\.$/, 409],
  [/^Ambiguous card id prefix: [^\n|]{1,200} \(at least 2 matches\)$/, 422],
  [/^Sessions boards do not hold cards$/, 422],
  [/^board id must match [^\s|]{1,60}$/, 422],
  [/^(?:title|notes|labels|parents|comment body) (?:is required|must be \d+ characters or fewer(?: \(got \d+\))?)\.$/, 422],
  [/^missing scope: [\w.:-]{1,60}$/, 403],
];

/** Added to a failed change whose outcome Nerve does not know: sending it again could make it twice. */
const MAY_HAVE_CHANGED = ' The change may have gone through: check the card before you try again.';

/**
 * The answer for a failed Workboard call: not available on this gateway, refused, failed inside the
 * gateway, or not answered. Anything else is a fault of Nerve's own and is rethrown.
 */
function workboardFailure(c: Context, err: unknown, action: boolean) {
  const missing = unsupportedRequirement(err);
  if (missing) return action ? gatewayUnsupportedAction(c, missing) : gatewayUnsupportedRead(c, missing);
  const outcome = action ? MAY_HAVE_CHANGED : '';
  if (err instanceof GatewayRpcResponseError) {
    if (err.gatewayCode === 'workboard_conflict') {
      return c.json({ ok: false, code: 'gateway_refused', error: 'The card changed while this request ran. Read it again and retry.' }, 409);
    }
    const refusal = REFUSALS.find(([words]) => words.test(err.message));
    if (refusal) return c.json({ ok: false, code: 'gateway_refused', error: err.message }, refusal[1]);
    console.error('[workboard] Gateway error:', err.message);
    return c.json({ ok: false, code: 'gateway_error', error: `The gateway reported an error. The Nerve log has the details.${outcome}` }, 502);
  }
  if (err instanceof GatewayRpcTransportError) {
    console.error('[workboard] No answer from the gateway:', err.message);
    return c.json({ ok: false, code: 'gateway_unavailable', error: `The gateway did not answer.${outcome}` }, 504);
  }
  throw err;
}

const createSchema = z.object({
  title: z.string().trim().min(1).max(180),
  notes: z.string().max(4000).optional(),
  status: cardStatus.optional(),
  priority: priority.optional(),
  agentId: z.string().trim().min(1).optional(),
  labels: z.array(z.string().max(40)).max(12).optional(),
  boardId: z.string().trim().min(1).optional(),
  parents: z.array(z.string().trim().min(1)).max(20).optional(),
});

const patchSchema = z.object({
  title: z.string().trim().min(1).max(180).optional(),
  notes: z.string().max(4000).optional(),
  status: cardStatus.optional(),
  priority: priority.optional(),
  agentId: z.string().trim().min(1).nullable().optional(),
  labels: z.array(z.string().max(40)).max(12).optional(),
}).refine((patch) => Object.keys(patch).length > 0, { message: 'Provide at least one field to change.' });

const moveSchema = z.object({
  status: cardStatus,
  boardId: z.string().trim().min(1).optional(),
  position: z.number().int().min(0).optional(),
});

const cursorSchema = z.object({
  position: z.number().finite(),
  createdAt: z.number().finite(),
  id: z.string().min(1),
});

const DEFAULT_CARD_LIMIT = 100;
const MAX_CARD_LIMIT = 200;
const MAX_CARD_PAGES = 50;

/** Parse the `after` query param: a URL-encoded JSON Workboard cursor. */
function parseCursor(raw: string | undefined): { cursor?: WorkboardCardCursor; error?: string } {
  if (raw === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { error: 'after must be a JSON-encoded cursor { position, createdAt, id }' };
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) {
    return { error: 'after must be a JSON-encoded cursor { position, createdAt, id }' };
  }
  return { cursor: parsed.data };
}

/** Filters the Gateway does not apply itself; Nerve filters its pages locally. */
function matchesCard(
  card: WorkboardCard,
  filters: { status?: string; agentId?: string; includeArchived?: boolean },
): boolean {
  if (filters.status && card.status !== filters.status) return false;
  if (filters.agentId && card.agentId !== filters.agentId) return false;
  if (!filters.includeArchived && (card.metadata?.archivedAt != null || card.archivedAt != null)) return false;
  return true;
}

const reassignSchema = z.object({
  agentId: z.string().trim().min(1).nullable(),
});

const commentSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

app.get('/api/workboard/boards', rateLimitPolling, async (c) => {
  try {
    const boards = await listWorkboardBoards();
    return c.json({ ok: true, boards });
  } catch (err) {
    return workboardFailure(c, err, false);
  }
});

app.get('/api/workboard/cards', rateLimitPolling, async (c) => {
  const query = c.req.query();
  const limitRaw = query.limit;
  let limit = DEFAULT_CARD_LIMIT;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CARD_LIMIT) {
      return c.json({ error: 'invalid_request', details: 'limit must be an integer between 1 and ' + MAX_CARD_LIMIT }, 400);
    }
  }
  const status = query.status?.trim() || undefined;
  if (status && !(CARD_STATUSES as readonly string[]).includes(status)) {
    return c.json({ error: 'invalid_request', details: 'unknown status', allowed: CARD_STATUSES }, 400);
  }
  const agentId = query.agentId?.trim() || undefined;
  const includeArchived = query.includeArchived === 'true' ? true : undefined;
  const cursor = parseCursor(query.after);
  if (cursor.error) {
    return c.json({ error: 'invalid_request', details: cursor.error }, 400);
  }
  const filtered = Boolean(status || agentId || !includeArchived);
  try {
    const boardId = query.boardId?.trim() || undefined;
    const cards: WorkboardCard[] = [];
    let revision: unknown;
    let total: number | undefined;
    let nextCursor: unknown;
    let after = cursor.cursor;
    for (let page = 0; page < MAX_CARD_PAGES && cards.length < limit; page += 1) {
      const result = await listWorkboardCards({ boardId, after });
      revision = result.revision ?? revision;
      if (!filtered && result.total !== undefined) total = result.total;
      // Older Gateways ignore after and return the full board in display order.
      const resumeId = after?.id;
      const start = resumeId ? result.cards.findIndex((card) => card.id === resumeId) + 1 : 0;
      const matching = result.cards.slice(start).filter((card) => matchesCard(card, { status, agentId, includeArchived }));
      const remaining = limit - cards.length;
      if (matching.length > remaining) {
        cards.push(...matching.slice(0, remaining));
        const last = cards[cards.length - 1]!;
        nextCursor = { position: last.position, createdAt: last.createdAt, id: last.id };
        break;
      }
      cards.push(...matching);
      if (cards.length >= limit) {
        nextCursor = result.nextCursor;
        break;
      }
      // Kept for the caller too: a sparse filter can use up the pages before it fills the limit.
      nextCursor = result.nextCursor;
      if (nextCursor === undefined) break;
      after = nextCursor as WorkboardCardCursor;
    }
    return c.json({
      ok: true,
      cards,
      ...(total === undefined ? {} : { total }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(revision === undefined ? {} : { revision }),
    });
  } catch (err) {
    return workboardFailure(c, err, false);
  }
});

app.get('/api/workboard/stats', rateLimitGeneral, async (c) => {
  try {
    const stats = await workboardStats();
    return c.json({ ok: true, stats });
  } catch (err) {
    return workboardFailure(c, err, false);
  }
});

app.post('/api/workboard/cards', rateLimitGeneral, async (c) => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  try {
    const card = await createWorkboardCard(parsed.data);
    return c.json({ ok: true, card }, 201);
  } catch (err) {
    return workboardFailure(c, err, true);
  }
});

app.patch('/api/workboard/cards/:id', rateLimitGeneral, async (c) => {
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request', details: 'card id is required' }, 400);
  const parsed = patchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  try {
    const card = await updateWorkboardCard(id, parsed.data);
    return c.json({ ok: true, card });
  } catch (err) {
    return workboardFailure(c, err, true);
  }
});

app.post('/api/workboard/cards/:id/move', rateLimitGeneral, async (c) => {
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request', details: 'card id is required' }, 400);
  const parsed = moveSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  if (parsed.data.boardId !== undefined) {
    return c.json({ error: 'invalid_request', details: 'boardId is not supported on move; cards stay on their current board' }, 400);
  }
  try {
    const card = await moveWorkboardCard(id, parsed.data.status, {
      position: parsed.data.position,
    });
    return c.json({ ok: true, card });
  } catch (err) {
    return workboardFailure(c, err, true);
  }
});

app.post('/api/workboard/cards/:id/reassign', rateLimitGeneral, async (c) => {
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request', details: 'card id is required' }, 400);
  const parsed = reassignSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  try {
    const card = await reassignWorkboardCard(id, parsed.data.agentId);
    return c.json({ ok: true, card });
  } catch (err) {
    return workboardFailure(c, err, true);
  }
});

app.post('/api/workboard/cards/:id/comment', rateLimitGeneral, async (c) => {
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request', details: 'card id is required' }, 400);
  const parsed = commentSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  try {
    await commentWorkboardCard(id, parsed.data.body);
    return c.json({ ok: true });
  } catch (err) {
    return workboardFailure(c, err, true);
  }
});

export default app;
