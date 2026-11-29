/**
 * Web push routes. All sit behind the normal `/api` auth middleware.
 *
 * GET  /api/push/public-key   — VAPID public key for `pushManager.subscribe`
 * POST /api/push/subscribe    — register (or refresh) this device's subscription
 * POST /api/push/unsubscribe  — remove a subscription by endpoint
 * POST /api/push/test         — send a test notice to one device or all devices
 *
 * Server code that wants to notify the operator calls `sendPush` from
 * `server/lib/push/send.ts`; there is deliberately no generic "send anything"
 * HTTP route.
 * @module
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { rateLimit, rateLimitGeneral } from '../middleware/rate-limit.js';
import { getVapidConfig, VapidConfigError } from '../lib/push/vapid.js';
import {
  getSubscriptionStore,
  pushSubscriptionSchema,
  validatePushEndpoint,
} from '../lib/push/subscriptions.js';
import { sendPush } from '../lib/push/send.js';
import { PushPayloadError } from '../lib/push/payload.js';

const app = new Hono();

/** A test push is a real push-service round trip; keep it deliberate. */
const rateLimitPushTest = rateLimit({ maxRequests: 5, windowMs: 60 * 1000 });

const subscribeSchema = z.object({
  subscription: pushSubscriptionSchema,
  /**
   * The application server key the browser subscribed with (it is not part of
   * `subscription.toJSON()`). When present it must equal the server's current
   * VAPID key, so a rotation between the key fetch and this call is refused
   * instead of recording a subscription the push service will reject.
   */
  applicationServerKey: z.string().min(1).max(256).optional(),
  /** Set by the worker's `pushsubscriptionchange` to retire the replaced endpoint. */
  oldEndpoint: z.string().min(1).max(2048).optional(),
});

const unsubscribeSchema = z.object({ endpoint: z.string().min(1).max(2048) });
const testSchema = z.object({ endpoint: z.string().min(1).max(2048).optional() });

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/**
 * Like {@link readJson}, but a body that is missing or not parseable is an
 * error rather than `undefined`, so a route can tell "no body" from `{}`.
 */
async function readJsonStrict(c: {
  req: { text: () => Promise<string> };
}): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: JSON.parse(await c.req.text()) };
  } catch {
    return { ok: false };
  }
}

function vapidOrNull() {
  try {
    return { config: getVapidConfig(), error: null };
  } catch (err) {
    if (err instanceof VapidConfigError) return { config: null, error: err.message };
    throw err;
  }
}

app.get('/api/push/public-key', rateLimitGeneral, (c) => {
  const { config, error } = vapidOrNull();
  if (!config) return c.json({ error: `Push is not configured: ${error}` }, 503);
  return c.json({ publicKey: config.publicKey });
});

app.post('/api/push/subscribe', rateLimitGeneral, async (c) => {
  const parsed = subscribeSchema.safeParse(await readJson(c));
  if (!parsed.success) return c.json({ error: 'Invalid subscription' }, 400);

  const { subscription, oldEndpoint, applicationServerKey } = parsed.data;
  const endpointProblem = validatePushEndpoint(subscription.endpoint);
  if (endpointProblem) return c.json({ error: `Invalid subscription: ${endpointProblem}` }, 400);

  const { config, error } = vapidOrNull();
  if (!config) return c.json({ error: `Push is not configured: ${error}` }, 503);

  if (applicationServerKey !== undefined && applicationServerKey !== config.publicKey) {
    return c.json({ error: 'The push key changed. Fetch the public key and subscribe again.' }, 409);
  }

  const store = getSubscriptionStore();
  const result = await store.upsert(subscription, {
    vapidPublicKey: config.publicKey,
    userAgent: c.req.header('user-agent') ?? undefined,
  });
  if (oldEndpoint && oldEndpoint !== subscription.endpoint) await store.remove(oldEndpoint);

  return c.json({ ok: true, created: result.created }, result.created ? 201 : 200);
});

app.post('/api/push/unsubscribe', rateLimitGeneral, async (c) => {
  const parsed = unsubscribeSchema.safeParse(await readJson(c));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);

  const removed = await getSubscriptionStore().remove(parsed.data.endpoint);
  // Idempotent: unsubscribing a device the server already forgot is success.
  return c.json({ ok: true, removed });
});

app.post('/api/push/test', rateLimitPushTest, async (c) => {
  // A truncated or `null` body must not fall through to "notify every device".
  // Broadcasting takes an explicit `{}`.
  const body = await readJsonStrict(c);
  if (!body.ok) return c.json({ error: 'Invalid request: send a JSON object (use {} to notify every device)' }, 400);
  const parsed = testSchema.safeParse(body.value);
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);

  const { config, error } = vapidOrNull();
  if (!config) return c.json({ error: `Push is not configured: ${error}` }, 503);

  const { endpoint } = parsed.data;
  if (endpoint && !(await getSubscriptionStore().get(endpoint))) {
    return c.json({ error: 'This device is not subscribed. Enable notifications again.' }, 404);
  }

  try {
    const result = await sendPush(
      {
        kind: 'notice',
        title: 'Nerve notifications are on',
        body: 'This device will be notified when an agent needs you.',
        tag: 'nerve-test',
        url: '/',
      },
      { endpoint, ttl: 60 },
    );
    return c.json({ ok: result.delivered > 0, ...result });
  } catch (err) {
    if (err instanceof PushPayloadError) return c.json({ error: err.message }, 400);
    throw err;
  }
});

export default app;
