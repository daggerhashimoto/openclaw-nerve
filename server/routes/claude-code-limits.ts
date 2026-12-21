/**
 * GET /api/claude-code-limits: Claude plan limits (session and weekly windows).
 *
 * Reads the Gateway's `usage.status` first. Only when it reports no Claude
 * windows does this fall back to the Claude CLI: it spawns the CLI via PTY
 * (see {@link getClaudeUsage}), captures the `/usage` output, and normalises
 * reset timestamps to epoch-ms so the frontend doesn't need to parse Claude's
 * human-readable time strings. The CLI result is cached via
 * {@link createCachedFetch} (5 min TTL, 30 s on a failure worth retrying); the
 * Gateway answer is cached for a minute in `gateway-usage`. A Gateway that failed
 * and a host with no CLI answer with the Gateway's error, not as "no source".
 * @module
 */

import { Hono } from 'hono';
import { createCachedFetch } from '../lib/cached-fetch.js';
import { fetchUsageStatus, findProviderWindows, pickWindows, planLimitsLate, type LimitWindow as GatewayWindow } from '../lib/gateway-usage.js';
import { getClaudeUsage, type ClaudeUsageFailure } from '../services/claude-usage.js';

const app = new Hono();

// ── Types ────────────────────────────────────────────────────────────

interface RawLimitWindow {
  used_percent: number;
  left_percent: number;
  resets_at: string;
}

interface NormalisedLimitWindow {
  used_percent: number;
  left_percent: number;
  resets_at_epoch: number | null;
  resets_at_raw: string;
}

/** One quota window in the shape every limits source is turned into. */
interface PlanWindow {
  /** The label the source gave it, such as `5h` or `Week`. */
  label: string;
  used_percent: number;
  left_percent: number;
  /** Reset time in epoch milliseconds, or null when it could not be read. */
  resets_at_epoch: number | null;
}

interface ClaudeCodeLimitsResponse {
  available: boolean;
  source?: 'gateway' | 'claude-cli';
  plan?: string | null;
  /** Every window, in one shape for all sources. */
  windows?: PlanWindow[];
  session_limit?: NormalisedLimitWindow;
  weekly_limit?: NormalisedLimitWindow;
  /** Why there are no limits. */
  error?: string;
  /** `no-source` when nothing here could have them (the panel hides the section); `error` when a source failed. */
  reason?: 'no-source' | 'error';
  /** What went wrong with the CLI, as a code: `not-installed`, `first-run`, `not-signed-in`, `start-timeout`, `no-data` or `spawn-failed`. */
  failure?: ClaudeUsageFailure;
}

// ── Reset-time parser ────────────────────────────────────────────────
// Claude CLI outputs times like "7:59pm", "1am", "Feb 13, 6:59pm", "Nov 24 at 11pm", all UTC.

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function extractTimeZone(raw: string): string | null {
  const match = raw.match(/\(([^)]+)\)/);
  return match ? match[1].trim() : null;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function getZonedParts(epochMs: number, timeZone: string): {
  year: number; month: number; day: number; hour: number; minute: number;
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month) - 1,
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

function zonedWallClockToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const targetAsUtc = Date.UTC(year, month, day, hour, minute);
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC' || timeZone === 'GMT') {
    return targetAsUtc;
  }
  let guess = targetAsUtc;
  for (let i = 0; i < 2; i++) {
    const zoned = getZonedParts(guess, timeZone);
    const zonedAsUtc = Date.UTC(zoned.year, zoned.month, zoned.day, zoned.hour, zoned.minute);
    const diff = targetAsUtc - zonedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseClaudeResetToEpochMs(raw: string, nowMs = Date.now()): number | null {
  if (!raw) return null;
  const rawTz = extractTimeZone(raw);
  const timeZone = rawTz ?? 'UTC';
  if (rawTz && !isValidTimeZone(rawTz)) {
    return null;
  }

  const s = raw.replace(/\s*\([^)]*\)\s*/g, '').trim();

  // "7:59pm", "7:59 pm"
  const hhmm = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (hhmm) {
    const h24 = (parseInt(hhmm[1], 10) % 12) + (hhmm[3].toLowerCase() === 'pm' ? 12 : 0);
    const min = parseInt(hhmm[2], 10);
    const nowParts = getZonedParts(nowMs, timeZone);
    let ts = zonedWallClockToEpochMs(nowParts.year, nowParts.month, nowParts.day, h24, min, timeZone);
    if (ts <= nowMs) {
      ts = zonedWallClockToEpochMs(nowParts.year, nowParts.month, nowParts.day + 1, h24, min, timeZone);
    }
    return ts;
  }

  // "1am", "7pm"
  const hOnly = s.match(/^(\d{1,2})\s*(am|pm)$/i);
  if (hOnly) {
    const h24 = (parseInt(hOnly[1], 10) % 12) + (hOnly[2].toLowerCase() === 'pm' ? 12 : 0);
    const nowParts = getZonedParts(nowMs, timeZone);
    let ts = zonedWallClockToEpochMs(nowParts.year, nowParts.month, nowParts.day, h24, 0, timeZone);
    if (ts <= nowMs) {
      ts = zonedWallClockToEpochMs(nowParts.year, nowParts.month, nowParts.day + 1, h24, 0, timeZone);
    }
    return ts;
  }

  // "Feb 13, 6:59pm", "Feb 13 at 6:59pm"
  const dt = s.match(/^([A-Za-z]{3})\s+(\d{1,2})(?:,\s*|,?\s+at\s+)(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (dt) {
    const monthKey = dt[1].toLowerCase();
    const mon = Object.hasOwn(MONTHS, monthKey) ? MONTHS[monthKey] : null;
    if (mon == null) return null;
    const day = parseInt(dt[2], 10);
    const h24 = (parseInt(dt[3], 10) % 12) + (dt[5].toLowerCase() === 'pm' ? 12 : 0);
    const min = parseInt(dt[4], 10);
    const y = getZonedParts(nowMs, timeZone).year;
    let ts = zonedWallClockToEpochMs(y, mon, day, h24, min, timeZone);
    if (ts <= nowMs - 7 * 86_400_000) {
      ts = zonedWallClockToEpochMs(y + 1, mon, day, h24, min, timeZone);
    }
    return ts;
  }

  // "Feb 13, 7pm", "Feb 13 at 7pm"
  const dh = s.match(/^([A-Za-z]{3})\s+(\d{1,2})(?:,\s*|,?\s+at\s+)(\d{1,2})\s*(am|pm)$/i);
  if (dh) {
    const monthKey = dh[1].toLowerCase();
    const mon = Object.hasOwn(MONTHS, monthKey) ? MONTHS[monthKey] : null;
    if (mon == null) return null;
    const day = parseInt(dh[2], 10);
    const h24 = (parseInt(dh[3], 10) % 12) + (dh[4].toLowerCase() === 'pm' ? 12 : 0);
    const y = getZonedParts(nowMs, timeZone).year;
    let ts = zonedWallClockToEpochMs(y, mon, day, h24, 0, timeZone);
    if (ts <= nowMs - 7 * 86_400_000) {
      ts = zonedWallClockToEpochMs(y + 1, mon, day, h24, 0, timeZone);
    }
    return ts;
  }

  return null;
}

function normaliseWindow(w: RawLimitWindow): NormalisedLimitWindow {
  return {
    used_percent: w.used_percent,
    left_percent: w.left_percent,
    resets_at_epoch: parseClaudeResetToEpochMs(w.resets_at),
    resets_at_raw: w.resets_at,
  };
}

// ── Sources ──────────────────────────────────────────────────────────

/** Provider ids the Gateway may use for the Claude plan. */
const CLAUDE_PROVIDER_IDS = ['anthropic', 'claude-cli'];

function legacyWindow(w: GatewayWindow | undefined): NormalisedLimitWindow | undefined {
  if (!w) return undefined;
  return {
    used_percent: w.used_percent,
    left_percent: w.left_percent,
    resets_at_epoch: w.resets_at_epoch,
    resets_at_raw: w.resets_at_epoch === null ? '' : new Date(w.resets_at_epoch).toISOString(),
  };
}

/** The Claude CLI on this host: the fallback for a Gateway that reports no Claude windows. */
async function getCliLimits(): Promise<ClaudeCodeLimitsResponse> {
  try {
    const raw = await getClaudeUsage();
    const session = raw.session_limit ? normaliseWindow(raw.session_limit) : undefined;
    const week = raw.weekly_limit ? normaliseWindow(raw.weekly_limit) : undefined;
    if (!raw.available) {
      return {
        available: false,
        // A CLI that is not installed is no source at all; every other failure is worth saying.
        reason: raw.reason === 'not-installed' ? 'no-source' : 'error',
        failure: raw.reason,
        error: raw.error,
      };
    }
    const windows: PlanWindow[] = [];
    if (session) windows.push({ label: '5h', used_percent: session.used_percent, left_percent: session.left_percent, resets_at_epoch: session.resets_at_epoch });
    if (week) windows.push({ label: 'Week', used_percent: week.used_percent, left_percent: week.left_percent, resets_at_epoch: week.resets_at_epoch });
    return { available: true, source: 'claude-cli', windows, session_limit: session, weekly_limit: week };
  } catch (error) {
    console.error('Error fetching Claude Code limits:', error);
    return {
      available: false,
      reason: 'error',
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

// A run that found the CLI but no usage screen will find the same next time, so it is kept as long as a success.
const getCliLimitsCached = createCachedFetch(getCliLimits, undefined, {
  isValid: (r) => r.available || r.failure === 'no-data',
});

async function getClaudeCodeLimits(): Promise<ClaudeCodeLimitsResponse> {
  const status = await fetchUsageStatus();
  const claude = findProviderWindows(status.providers, CLAUDE_PROVIDER_IDS);
  if (claude) {
    const { short, week } = pickWindows(claude.windows);
    return {
      available: true,
      source: 'gateway',
      plan: claude.plan,
      windows: claude.windows,
      session_limit: legacyWindow(short),
      weekly_limit: legacyWindow(week),
    };
  }

  const cli = await getCliLimitsCached();
  // No CLI on this host hides the section, which would read as "no Claude source" when the Gateway is what failed.
  // A Gateway that has no usage.status, or answered without Claude, is still no source.
  if (cli.reason === 'no-source' && status.error && !status.unsupported) {
    return { available: false, reason: 'error', error: `The Gateway could not report plan limits: ${status.error}` };
  }
  if (cli.reason === 'no-source' && planLimitsLate(status.providers, CLAUDE_PROVIDER_IDS)) {
    return { available: false, reason: 'error', error: 'The Gateway could not read the Claude plan limits' };
  }
  return cli;
}

// ── Route ────────────────────────────────────────────────────────────

app.get('/api/claude-code-limits', async (c) => {
  try {
    return c.json(await getClaudeCodeLimits());
  } catch (error) {
    console.error('Error in claude-code-limits endpoint:', error);
    return c.json({ available: false, error: 'Failed to fetch Claude Code limits' }, 500);
  }
});

export default app;
