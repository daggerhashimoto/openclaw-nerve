/**
 * Agent → operator call requests.
 *
 * Operator (session cookie, or any local caller when NERVE_AUTH is off):
 *   GET  /api/calls                 — { active, missed, unseenMissed }
 *   POST /api/calls/:id/answer      — ringing → answered
 *   POST /api/calls/:id/decline     — ringing → declined
 *   POST /api/calls/seen            — mark every missed call as seen
 *   POST /api/calls/:id/dismiss     — remove a missed call from the list
 *
 * Operator or agent (Authorization: Bearer $NERVE_CALLS_TOKEN):
 *   POST /api/calls                 — place a call: { sessionKey, reason, urgency?, agentId? }
 *   GET  /api/calls/:id[?waitMs=N]  — read one request; long-polls up to 55 s while ringing
 *   POST /api/calls/:id/cancel      — ringing → cancelled (the agent hung up)
 *
 * SSE (`/api/events`): `call.incoming` when a request starts ringing and
 * `call.updated` on every later change, both `{ request }`.
 *
 * Installed PWA (iPhone, desktop): a Web Push `call` message rings the
 * subscribed devices and a `call-cancel` with the same tag closes the
 * notification when the call ends. Android phones ring through the native app.
 * Native app (`NERVE_NATIVE_PUSH=fcm`): a sealed FCM message rings the
 * registered Android phones and a second one stops them when the call ends.
 * @module
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { resolveCallsCaller, type CallsCaller } from '../lib/calls-auth.js';
import {
  addCallRequestNotifier,
  CALL_ID_RE,
  CLIENT_ID_RE,
  getCallRequestStore,
  type TransitionResult,
} from '../lib/call-requests.js';
import { registerNativeCallNotifier } from '../lib/native-push/index.js';
import { registerWebPushCallNotifier } from '../lib/push/call-notifier.js';
import { broadcast } from './events.js';

const app = new Hono();

const MAX_WAIT_MS = 55_000;

const agentSessionKeySchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => /^agent:[^:\s]{1,64}:\S{1,200}$/.test(value), {
    message: 'sessionKey must be an agent-scoped key, for example agent:linus:main',
  });

const createSchema = z.object({
  sessionKey: agentSessionKeySchema,
  agentId: z.string().regex(/^[^:\s]{1,64}$/).optional(),
  reason: z.string().trim().min(1, 'reason is required').max(500, 'reason must be at most 500 characters'),
  urgency: z.enum(['normal', 'critical']).optional(),
});

// ── In-app delivery: the SSE stream ──────────────────────────────────

addCallRequestNotifier({
  onIncomingCall: (request) => broadcast('call.incoming', { request }),
  onCallRequestEnded: (request) => broadcast('call.updated', { request }),
  onCallRequestUpdated: (request) => broadcast('call.updated', { request }),
});

// ── Installed PWA delivery: Web Push to iPhone and desktop ───────────

// Inert while no device is subscribed; a broken VAPID setup is logged, never thrown.
registerWebPushCallNotifier(addCallRequestNotifier);

// ── Native app delivery: FCM to the Android app ──────────────────────

// Registers nothing unless NERVE_NATIVE_PUSH=fcm and its settings are valid.
registerNativeCallNotifier(addCallRequestNotifier);

// ── Helpers ──────────────────────────────────────────────────────────

type Json = (body: unknown, status?: number) => Response;

function requireCaller(c: Context, allowed: readonly CallsCaller[]): CallsCaller | Response {
  const caller = resolveCallsCaller(c);
  const json = c.json.bind(c) as Json;
  if (caller === 'invalid') return json({ error: 'Invalid calls token', code: 'unauthorized' }, 401);
  if (caller === null) return json({ error: 'Authentication required', code: 'unauthorized' }, 401);
  if (!allowed.includes(caller)) {
    return json({ error: 'The calls token cannot do this; it needs the operator session.', code: 'forbidden' }, 403);
  }
  return caller;
}

function readId(c: Context): string | null {
  const id = c.req.param('id') ?? '';
  return CALL_ID_RE.test(id) ? id : null;
}

/** The optional `clientId` an operator client sends with answer and decline. */
async function readClientId(c: Context): Promise<string | undefined> {
  try {
    const body = await c.req.json() as { clientId?: unknown };
    return typeof body.clientId === 'string' && CLIENT_ID_RE.test(body.clientId) ? body.clientId : undefined;
  } catch {
    return undefined;
  }
}

function transitionResponse(c: Context, result: TransitionResult): Response {
  const json = c.json.bind(c) as Json;
  if (result.ok) return json({ request: result.request });
  if (result.code === 'not_found') return json({ error: 'Call request not found', code: 'not_found' }, 404);
  return json({
    error: `This call is no longer ringing (${result.request.state}).`,
    code: 'not_ringing',
    request: result.request,
  }, 409);
}

// ── Routes ───────────────────────────────────────────────────────────

app.get('/api/calls', rateLimitGeneral, (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const store = getCallRequestStore();
  // One clock reading for all three, so they describe the same moment.
  const now = Date.now();
  return c.json({
    active: store.getActive(now),
    missed: store.listMissed(now),
    unseenMissed: store.unseenMissedCount(now),
  });
});

app.post('/api/calls', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;

  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid request', code: 'invalid_request' }, 400);
  }
  const { sessionKey, reason, urgency } = parsed.data;
  const agentId = sessionKey.split(':')[1];
  if (parsed.data.agentId && parsed.data.agentId !== agentId) {
    return c.json({ error: 'agentId does not match the sessionKey', code: 'invalid_request' }, 400);
  }

  const result = getCallRequestStore().create({ agentId, sessionKey, reason, urgency });
  if (result.ok) return c.json({ request: result.request }, 201);

  if (result.code === 'rate_limited') {
    const retryAfterSeconds = Math.ceil((result.retryAfterMs ?? 60_000) / 1000);
    c.header('Retry-After', String(retryAfterSeconds));
    return c.json({ error: result.message, code: result.code, retryAfterSeconds }, 429);
  }
  return c.json({
    error: result.message,
    code: result.code,
    ...(result.active ? { active: { id: result.active.id, agentId: result.active.agentId } } : {}),
  }, 409);
});

app.post('/api/calls/seen', rateLimitGeneral, (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const store = getCallRequestStore();
  const changed = store.markMissedSeen();
  return c.json({ ok: true, changed: changed.length, unseenMissed: store.unseenMissedCount() });
});

app.get('/api/calls/:id', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const id = readId(c);
  if (!id) return c.json({ error: 'Invalid call id', code: 'invalid_request' }, 400);

  const store = getCallRequestStore();
  const waitRaw = Number(c.req.query('waitMs') ?? 0);
  const waitMs = Number.isFinite(waitRaw) ? Math.min(MAX_WAIT_MS, Math.max(0, Math.floor(waitRaw))) : 0;
  const request = waitMs > 0 ? await store.waitForResolution(id, waitMs, c.req.raw.signal) : store.get(id);
  if (!request) return c.json({ error: 'Call request not found', code: 'not_found' }, 404);
  return c.json({ request: request });
});

app.post('/api/calls/:id/answer', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const id = readId(c);
  if (!id) return c.json({ error: 'Invalid call id', code: 'invalid_request' }, 400);
  // Read the clock after the body: the deadline check is against when the action is applied.
  const clientId = await readClientId(c);
  return transitionResponse(c, getCallRequestStore().answer(id, Date.now(), clientId));
});

app.post('/api/calls/:id/decline', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const id = readId(c);
  if (!id) return c.json({ error: 'Invalid call id', code: 'invalid_request' }, 400);
  const clientId = await readClientId(c);
  return transitionResponse(c, getCallRequestStore().decline(id, Date.now(), clientId));
});

app.post('/api/calls/:id/cancel', rateLimitGeneral, (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const id = readId(c);
  if (!id) return c.json({ error: 'Invalid call id', code: 'invalid_request' }, 400);
  return transitionResponse(c, getCallRequestStore().cancel(id));
});

app.post('/api/calls/:id/dismiss', rateLimitGeneral, (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const id = readId(c);
  if (!id) return c.json({ error: 'Invalid call id', code: 'invalid_request' }, 400);
  const result = getCallRequestStore().dismiss(id);
  if (!result.ok && result.code === 'not_ringing') {
    return c.json({ error: 'A ringing call cannot be dismissed', code: 'still_ringing', request: result.request }, 409);
  }
  return transitionResponse(c, result);
});

export default app;
