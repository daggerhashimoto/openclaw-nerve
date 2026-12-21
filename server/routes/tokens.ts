/**
 * GET /api/tokens: Token usage and spend for one date range.
 *
 * Reads the Gateway's `sessions.usage` (see {@link fetchUsageReport}), so it
 * covers every agent, needs no local files and works when the Gateway runs on
 * another host. Only an older Gateway without that method falls back to
 * scanning `.jsonl` transcripts on disk, and that scan has no date range.
 * Results are cached for 60 s (30 s while OpenClaw is still refreshing).
 * @module
 */

import { Hono } from 'hono';
import {
  DEFAULT_USAGE_RANGE,
  assembleReport,
  fetchUsageReport,
  isUnsupportedMethodError,
  isUsageRange,
  isValidTimeZone,
  serverTimeZone,
  type UsageRange,
  type UsageReport,
  type UsageRow,
} from '../lib/gateway-usage.js';
import { createCachedFetch } from '../lib/cached-fetch.js';
import {
  resolveSessionTranscriptDirs,
  scanTranscriptUsageFromDirs,
} from '../lib/token-usage.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { config } from '../lib/config.js';
import { gatewayLacks, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import fs from 'node:fs/promises';

const app = new Hono();

// ── Report loading ───────────────────────────────────────────────────

/** Spend from the legacy transcript layout, for a Gateway that predates `sessions.usage`. */
async function scanTranscriptReport(): Promise<UsageReport> {
  const sessionDirs = await resolveSessionTranscriptDirs(config.sessionsDir);
  const data = await scanTranscriptUsageFromDirs(sessionDirs);
  const rows: UsageRow[] = data.entries.map((entry) => ({
    source: entry.source,
    cost: entry.cost,
    messageCount: entry.messageCount,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheWriteTokens: 0,
    totalTokens: entry.inputTokens + entry.outputTokens + entry.cacheReadTokens,
    errorCount: entry.errorCount,
    missingCostEntries: 0,
  }));
  return assembleReport(rows, new Set(), { source: 'files', range: 'all' });
}

/** Whether this host has OpenClaw session transcripts to scan at all. */
async function hasTranscriptDirs(): Promise<boolean> {
  for (const dir of await resolveSessionTranscriptDirs(config.sessionsDir)) {
    try {
      if ((await fs.stat(dir)).isDirectory()) return true;
    } catch {
      // not there
    }
  }
  return false;
}

async function loadReport(range: UsageRange, tz: string): Promise<UsageReport> {
  try {
    return await fetchUsageReport(range, tz);
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      // A gateway that lists its methods and refused sessions.usage, on a host with no transcripts
      // to fall back on, has no usage to show: say so rather than report nothing spent.
      if (await gatewayLacks('sessions.usage') && !(await hasTranscriptDirs())) {
        throw Object.assign(new Error('unknown method: sessions.usage'), { gatewayUnsupported: 'sessions.usage' });
      }
      return scanTranscriptReport();
    }
    throw err;
  }
}

// ── Cache ────────────────────────────────────────────────────────────

const MAX_CACHED_VIEWS = 16;

interface CachedReport {
  report: UsageReport;
  updatedAt: number;
}

interface View {
  fetch: () => Promise<CachedReport>;
  /** The last report that loaded, served with a note while the Gateway is failing. */
  lastGood: CachedReport | null;
}

const views = new Map<string, View>();

/** One cache per range and time zone. A report OpenClaw is still refreshing is retried after 30 s, not 60 s. */
function viewFor(range: UsageRange, tz: string): View {
  const key = `${range}|${tz}`;
  let view = views.get(key);
  if (view) {
    // Refresh recency order for LRU eviction.
    views.delete(key);
    views.set(key, view);
    return view;
  }

  if (views.size >= MAX_CACHED_VIEWS) {
    const oldestKey = views.keys().next().value;
    if (oldestKey !== undefined) views.delete(oldestKey);
  }
  const created: View = {
    lastGood: null,
    fetch: createCachedFetch(
      async () => {
        const report = await loadReport(range, tz);
        const entry: CachedReport = { report, updatedAt: Date.now() };
        created.lastGood = entry;
        return entry;
      },
      60_000,
      { isValid: (entry) => entry.report.cacheStatus === undefined || entry.report.cacheStatus === 'fresh' },
    ),
  };
  view = created;
  views.set(key, view);
  return view;
}

/** Forget every cached report (tests). */
export function resetTokenCaches(): void {
  views.clear();
}

// ── Route ────────────────────────────────────────────────────────────

app.get('/api/tokens', rateLimitGeneral, async (c) => {
  const rangeParam = c.req.query('range') ?? DEFAULT_USAGE_RANGE;
  if (!isUsageRange(rangeParam)) {
    return c.json({ error: 'Invalid range. Use today, 7d or 30d.' }, 400);
  }
  const tzParam = c.req.query('tz');
  const tz = tzParam && isValidTimeZone(tzParam) ? tzParam : serverTimeZone();

  const view = viewFor(rangeParam, tz);
  try {
    const { report, updatedAt } = await view.fetch();
    return c.json({ ...report, updatedAt });
  } catch (err) {
    const missing = unsupportedRequirement(err);
    if (missing) {
      return gatewayUnsupportedRead(c, missing, {
        ...assembleReport([], new Set(), { source: 'gateway', range: rangeParam }),
        updatedAt: Date.now(),
      });
    }
    const error = err instanceof Error ? err.message : 'Usage is unavailable';
    console.warn('[tokens] usage report failed:', error);
    if (view.lastGood) {
      return c.json({ ...view.lastGood.report, stale: true, error, updatedAt: view.lastGood.updatedAt });
    }
    return c.json({
      ...assembleReport([], new Set(), { source: 'gateway', range: rangeParam }),
      error,
      updatedAt: Date.now(),
    });
  }
});

export default app;
