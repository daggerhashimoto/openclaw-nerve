/**
 * Native app (Android and iOS) device registration and push status.
 * All routes sit behind the normal `/api` auth middleware.
 *
 * GET    /api/native/config            — provider status and public client settings
 * GET    /api/native/devices           — registered devices (no tokens or keys)
 * POST   /api/native/devices           — register or refresh this installation
 * DELETE /api/native/devices/:id       — unregister a device
 * POST   /api/native/devices/:id/test  — ring one device with a test call
 *
 * Calls themselves are pushed by the call-request notifier
 * (`createNativeCallNotifier`); there is no generic "send" route.
 * @module
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { rateLimit, rateLimitGeneral } from '../middleware/rate-limit.js';
import {
  getNativeDeviceStore,
  getNativePushDeliveryFor,
  getNativePushStatus,
} from '../lib/native-push/index.js';
import { DEVICE_ID_RE, toPublicDevice } from '../lib/native-push/devices.js';
import { decodePayloadKey } from '../lib/native-push/crypto.js';
import { buildTestCallMessage } from '../lib/native-push/payload.js';

const app = new Hono();

/** A test ring is a real push round trip and rings a phone; keep it deliberate. */
const rateLimitNativeTest = rateLimit({ maxRequests: 5, windowMs: 60 * 1000 });

const installationId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const payloadKey = z.string().min(40).max(64);
const displayName = z.string().trim().min(1).max(80).optional();
const appVersion = z.string().trim().min(1).max(40).optional();

const registerSchema = z.union([
  z.object({
    installationId,
    platform: z.literal('android'),
    provider: z.literal('fcm'),
    // FCM registration tokens are printable ASCII without spaces.
    token: z.string().min(16).max(4096).regex(/^[\x21-\x7e]+$/),
    key: payloadKey,
    name: displayName,
    appVersion,
  }),
  z.object({
    installationId,
    platform: z.literal('ios'),
    provider: z.literal('apns'),
    // PushKit hands the app a 32-byte token; it registers the hex form.
    token: z.string().regex(/^[0-9a-fA-F]{64}$/),
    key: payloadKey,
    environment: z.enum(['sandbox', 'production']).optional(),
    name: displayName,
    appVersion,
  }),
]);

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

app.get('/api/native/config', rateLimitGeneral, (c) => {
  const status = getNativePushStatus();
  if (!status.enabled) return c.json({ enabled: false, reason: status.reason });
  return c.json({
    enabled: true,
    provider: status.providers.join(','),
    providers: status.providers,
    ...(status.fcm ? { fcm: status.fcm.client } : {}),
    // Public APNs metadata. The key, Key ID and Team ID stay on the server.
    ...(status.apns ? { apns: { topic: status.apns.topic, environment: status.apns.environment } } : {}),
  });
});

app.get('/api/native/devices', rateLimitGeneral, (c) => {
  return c.json({ devices: getNativeDeviceStore().list().map(toPublicDevice) });
});

app.post('/api/native/devices', rateLimitGeneral, async (c) => {
  const status = getNativePushStatus();
  if (!status.enabled) return c.json({ error: status.reason, code: 'native_push_disabled' }, 503);

  const parsed = registerSchema.safeParse(await readJson(c));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return c.json({ error: `Invalid registration: ${issue?.path.join('.') || 'body'}`, code: 'invalid_request' }, 400);
  }
  if (!status.providers.includes(parsed.data.provider)) {
    return c.json({
      error: `Native push for ${parsed.data.provider} is off on this server.`,
      code: 'native_push_disabled',
    }, 503);
  }
  const key = decodePayloadKey(parsed.data.key);
  if (!key) return c.json({ error: 'Invalid registration: key must be 32 bytes, base64', code: 'invalid_request' }, 400);

  const { device, created } = getNativeDeviceStore().upsert({
    ...parsed.data,
    key: key.toString('base64'),
  });
  return c.json({ device: toPublicDevice(device), created }, created ? 201 : 200);
});

app.delete('/api/native/devices/:id', rateLimitGeneral, (c) => {
  const id = c.req.param('id');
  if (!DEVICE_ID_RE.test(id)) return c.json({ error: 'Invalid device id', code: 'invalid_request' }, 400);
  // Idempotent: forgetting a device the server already dropped is success.
  return c.json({ ok: true, removed: getNativeDeviceStore().remove(id) });
});

app.post('/api/native/devices/:id/test', rateLimitNativeTest, async (c) => {
  const id = c.req.param('id');
  if (!DEVICE_ID_RE.test(id)) return c.json({ error: 'Invalid device id', code: 'invalid_request' }, 400);

  const status = getNativePushStatus();
  if (!status.enabled) return c.json({ error: status.reason, code: 'native_push_disabled' }, 503);
  const device = getNativeDeviceStore().get(id);
  if (!device) return c.json({ error: 'This device is not registered. Open the app to register it again.', code: 'not_found' }, 404);

  const delivery = getNativePushDeliveryFor(device.provider);
  if (!delivery) return c.json({ error: `Native push for ${device.provider} is off on this server.`, code: 'native_push_disabled' }, 503);

  const outcome = await delivery.sendToDevice(device, buildTestCallMessage());
  if (outcome.ok) return c.json({ ok: true });
  return c.json({
    ok: false,
    error: outcome.removed
      ? 'The push service no longer accepts this device\'s token, so it was removed. Open the app to register again.'
      : `The push service did not accept the test push (${outcome.error ?? 'unknown error'})`,
    removed: outcome.removed,
  }, 502);
});

export default app;
