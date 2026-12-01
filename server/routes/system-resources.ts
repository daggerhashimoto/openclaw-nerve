/**
 * GET /api/system/resources: the host Nerve runs on: CPU, memory, disks,
 * network, processes and temperatures, plus a short history for sparklines.
 *
 * The route serves the signed-in operator's browser only. It sits behind the
 * session check like every other `/api` route, and no agent token or tool reaches
 * it: a calls token opens `/api/calls` and nothing else. Reading is cheap and
 * shared: one sampler (see `lib/system-resources/sampler.ts`) runs while someone
 * keeps asking and serves every reader from its cache.
 *
 * - `?view=summary` returns the three numbers the status bar shows and leaves
 *   the process table unread.
 * - `?since=<epoch ms>` trims `history` to points newer than that, so a poller
 *   only receives what it has not seen.
 *
 * Process entries carry a name and a PID, never a command line.
 * @module
 */

import { Hono } from 'hono';
import { rateLimitPolling } from '../middleware/rate-limit.js';
import { getSharedSampler } from '../lib/system-resources/shared-sampler.js';

const app = new Hono();

app.get('/api/system/resources', rateLimitPolling, async (c) => {
  const summaryOnly = c.req.query('view') === 'summary';
  const reading = await getSharedSampler().read({ detail: !summaryOnly });
  c.header('Cache-Control', 'no-store');
  if (summaryOnly) return c.json(reading.summary);

  const since = Number(c.req.query('since'));
  const history = Number.isFinite(since) && since > 0 ? reading.history.filter((point) => point.t > since) : reading.history;
  return c.json({ ...reading.snapshot, history });
});

export default app;
