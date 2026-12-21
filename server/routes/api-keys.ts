/**
 * API key management — read status and write keys to .env
 *
 * GET  /api/keys — returns which keys are configured (booleans, never exposes values)
 * PUT  /api/keys — accepts key values, writes to .env, updates runtime config
 * @module
 */

import { Hono } from 'hono';
import { config } from '../lib/config.js';
import { writeEnvKey } from '../lib/env-file.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const app = new Hono();

/** GET /api/keys — which API keys are configured */
app.get('/api/keys', rateLimitGeneral, (c) => {
  return c.json({
    openaiKeySet: !!config.openaiApiKey,
    replicateKeySet: !!config.replicateApiToken,
    xiaomiKeySet: !!config.mimoApiKey,
  });
});

const KEY_FIELDS = [
  { bodyKey: 'openaiKey', envKey: 'OPENAI_API_KEY', configKey: 'openaiApiKey' },
  { bodyKey: 'replicateToken', envKey: 'REPLICATE_API_TOKEN', configKey: 'replicateApiToken' },
  { bodyKey: 'mimoApiKey', envKey: 'MIMO_API_KEY', configKey: 'mimoApiKey' },
] as const;

/** PUT /api/keys — save API keys to .env and update runtime config */
app.put('/api/keys', rateLimitGeneral, async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.text('Invalid request', 400);
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return c.text('Invalid request', 400);
  }

  const body = raw as Record<string, unknown>;
  const updates: Array<{
    envKey: (typeof KEY_FIELDS)[number]['envKey'];
    configKey: (typeof KEY_FIELDS)[number]['configKey'];
    val: string;
  }> = [];

  for (const field of KEY_FIELDS) {
    const incoming = body[field.bodyKey];
    if (incoming === undefined) continue;
    if (typeof incoming !== 'string') {
      return c.text('Invalid request', 400);
    }
    const val = incoming.trim();
    const hasEveryQuoteKind = val.includes("'") && val.includes('"') && val.includes('`');
    if (/[\r\n]/.test(val) || hasEveryQuoteKind) {
      return c.text('Invalid request', 400);
    }
    updates.push({ envKey: field.envKey, configKey: field.configKey, val });
  }

  const results: string[] = [];
  try {
    for (const update of updates) {
      await writeEnvKey(update.envKey, update.val);
      // Update runtime config (cast away readonly for hot-reload)
      (config as Record<string, unknown>)[update.configKey] = update.val;
      results.push(update.val ? `${update.envKey} saved` : `${update.envKey} cleared`);
    }
  } catch {
    return c.text('Failed to save API keys', 500);
  }

  return c.json({
    ok: true,
    message: results.join(', ') || 'No changes',
    openaiKeySet: !!config.openaiApiKey,
    replicateKeySet: !!config.replicateApiToken,
    xiaomiKeySet: !!config.mimoApiKey,
  });
});

export default app;
