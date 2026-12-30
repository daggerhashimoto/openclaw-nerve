/**
 * Workboard API routes — Nerve's native view onto the OpenClaw Workboard plugin.
 *
 * The Workboard plugin keeps agent-owned cards in its own Gateway store. These
 * routes proxy that surface so the dashboard's unified view can read cards and
 * set, reassign, move or comment on them without a second local store:
 *
 * GET    /api/workboard/boards            — List boards
 * GET    /api/workboard/cards             — List cards (board, status, owner, paging)
 * GET    /api/workboard/stats             — Card statistics
 * POST   /api/workboard/cards             — Create a card
 * PATCH  /api/workboard/cards/:id         — Patch a card (title, notes, priority, labels, owner)
 * POST   /api/workboard/cards/:id/move    — Move a card to a status (and board/position)
 * POST   /api/workboard/cards/:id/reassign— Set the card's owner agent
 * POST   /api/workboard/cards/:id/comment — Add a comment
 *
 * A Gateway without the plugin answers each route with the shared
 * \`gateway_unsupported\` body: 200 for reads, 501 for actions.
 * @module
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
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
  WorkboardUnsupportedError,
} from '../lib/workboard-client.js';

const app = new Hono();

const CARD_STATUSES = ['triage', 'backlog', 'todo', 'scheduled', 'ready', 'running', 'review', 'blocked', 'done'] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const cardStatus = z.enum(CARD_STATUSES);
const priority = z.enum(PRIORITIES);

/** Report "not available on this gateway" for a Workboard failure, else rethrow. */
function unsupportedOrThrow(c: Parameters<typeof gatewayUnsupportedRead>[0], err: unknown, action: boolean) {
  const missing = unsupportedRequirement(err);
  if (missing) return action ? gatewayUnsupportedAction(c, missing) : gatewayUnsupportedRead(c, missing);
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
  /** Cards this card waits on; the Gateway holds it until they are done. */
  parents: z.array(z.string().trim().min(1).max(80)).min(1).max(50).optional(),
}).refine((patch) => Object.keys(patch).length > 0, { message: 'Provide at least one field to change.' });

const moveSchema = z.object({
  status: cardStatus,
  boardId: z.string().trim().min(1).optional(),
  position: z.number().int().min(0).optional(),
});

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
    return unsupportedOrThrow(c, err, false);
  }
});

app.get('/api/workboard/cards', rateLimitPolling, async (c) => {
  const query = c.req.query();
  const limitRaw = query.limit;
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'invalid_request', details: 'limit must be an integer between 1 and 200' }, 400);
    }
  }
  let after: unknown;
  if (query.after !== undefined) {
    try {
      after = JSON.parse(query.after);
    } catch {
      after = null;
    }
    if (!after || typeof after !== 'object' || Array.isArray(after)) {
      return c.json({ error: 'invalid_request', details: 'after must be a JSON cursor object' }, 400);
    }
  }
  const status = query.status?.trim() || undefined;
  const agentId = query.agentId?.trim() || undefined;
  const includeArchived = query.includeArchived === 'true';
  if (status && !(CARD_STATUSES as readonly string[]).includes(status)) {
    return c.json({ error: 'invalid_request', details: 'unknown status', allowed: CARD_STATUSES }, 400);
  }
  try {
    const result = await listWorkboardCards({
      boardId: query.boardId?.trim() || undefined,
      status,
      agentId,
      includeArchived: includeArchived || undefined,
      limit,
      after,
    });
    const cards = result.cards.filter((card) =>
      (!status || card.status === status) && (!agentId || card.agentId === agentId)
      && (includeArchived || card.archivedAt == null));
    if (limit !== undefined && cards.length > limit) {
      return c.json({ error: 'unsupported_limit', details: 'Gateway exceeded limit; retry without limit to avoid skipping cards.' }, 422);
    }
    return c.json({ ok: true, ...result, cards });
  } catch (err) {
    return unsupportedOrThrow(c, err, false);
  }
});

app.get('/api/workboard/stats', rateLimitGeneral, async (c) => {
  try {
    const stats = await workboardStats();
    return c.json({ ok: true, stats });
  } catch (err) {
    return unsupportedOrThrow(c, err, false);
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
    return unsupportedOrThrow(c, err, true);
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
    return unsupportedOrThrow(c, err, true);
  }
});

app.post('/api/workboard/cards/:id/move', rateLimitGeneral, async (c) => {
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request', details: 'card id is required' }, 400);
  const parsed = moveSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', details: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  try {
    const card = await moveWorkboardCard(id, parsed.data.status, {
      boardId: parsed.data.boardId,
      position: parsed.data.position,
    });
    return c.json({ ok: true, card });
  } catch (err) {
    return unsupportedOrThrow(c, err, true);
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
    return unsupportedOrThrow(c, err, true);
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
    return unsupportedOrThrow(c, err, true);
  }
});

export { WorkboardUnsupportedError };
export default app;
