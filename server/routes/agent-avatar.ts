/**
 * Agent avatar proxy.
 *
 * GET /api/agent-avatar/:agentId — Streams the agent's avatar picture from the
 * Gateway (/avatar/:id), so the browser needs no second origin and no
 * gateway credentials. Falls back to 404 when the gateway has no picture.
 * @module
 */

import { Hono } from 'hono';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { gatewayOrigin } from './chat-media.js';

const app = new Hono();

const AGENT_ID = /^[\w][\w.-]{0,63}$/;
const GATEWAY_TIMEOUT_MS = 8_000;

app.get('/api/agent-avatar/:agentId', rateLimitGeneral, async (c) => {
  const agentId = c.req.param('agentId');
  if (!AGENT_ID.test(agentId)) return c.text('Invalid agent id', 400);
  try {
    const upstream = await fetch(gatewayOrigin() + '/avatar/' + encodeURIComponent(agentId), {
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    if (!upstream.ok || !upstream.body) {
      return c.body(null, upstream.status === 404 ? 404 : 502);
    }
    return c.body(upstream.body, 200, {
      'Content-Type': upstream.headers.get('content-type') ?? 'image/png',
      'Cache-Control': 'private, max-age=300',
    });
  } catch {
    return c.text('Gateway unreachable', 502);
  }
});

export default app;
