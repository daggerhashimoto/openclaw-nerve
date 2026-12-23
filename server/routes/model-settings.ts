/**
 * Model settings API routes, for Models in Settings
 *
 * GET  /api/model-settings: every model and effort that can be set, and the models to pick from
 * POST /api/model-settings: save a list of changes, each answered on its own
 *
 * The rules live in `lib/model-settings.ts`.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { AgentListError, readModelSettings, saveModelSettings, type SettingChange } from '../lib/model-settings.js';
import { gatewayLacks, gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import { AGENT_ID_PATTERN } from '../lib/model-catalog.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const agentId = z.string().regex(AGENT_ID_PATTERN);
const choice = z.object({
  model: z.string().trim().min(1).max(300).nullable(),
  effort: z.string().trim().min(1).max(40).nullable(),
});
const saveSchema = z.object({
  changes: z.array(z.object({
    target: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('main'), agentId: agentId.nullable() }),
      z.object({ kind: z.literal('sub'), agentId: agentId.nullable() }),
      z.object({ kind: z.literal('chat'), agentId }),
      z.object({ kind: z.literal('cron'), id: z.string().min(1).max(200) }),
    ]),
    from: choice,
    to: choice,
  })).min(1).max(500),
});

const app = new Hono();

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

app.get('/api/model-settings', rateLimitGeneral, async (c) => {
  try {
    const view = await readModelSettings({ crons: !(await gatewayLacks('cron.list')) });
    return c.json({ ok: true, ...view });
  } catch (err) {
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedRead(c, missing);
    if (!(err instanceof AgentListError)) console.error('[model-settings] read failed:', message(err));
    return c.json({ ok: false, error: message(err) }, 502);
  }
});

app.post('/api/model-settings', rateLimitGeneral, async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const parsed = saveSchema.safeParse(raw);
  if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid body' }, 400);
  if (await gatewayLacks('config.patch')) return gatewayUnsupportedAction(c, 'config.patch');
  const changes: SettingChange[] = parsed.data.changes;
  const results = await saveModelSettings(changes);
  for (const [index, result] of results.entries()) {
    if (!result.ok && result.code === 'failed') console.error('[model-settings] save failed:', JSON.stringify(changes[index].target), result.error);
  }
  return c.json({ ok: true, results });
});

export default app;
