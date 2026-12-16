/**
 * GET /api/codex-limits: OpenAI plan limits (the ChatGPT / Codex windows).
 *
 * Reads the Gateway's `usage.status` first, which works on any host the
 * Gateway can reach. Only when it reports no OpenAI windows does this look at
 * the local Codex CLI: the OpenAI WHAM API with the access token in
 * `~/.codex/auth.json`, then the most recent local `.jsonl` session files.
 * The local fallback is cached via {@link createCachedFetch} (5 min TTL, 30 s
 * on failure); the Gateway answer is cached for a minute in `gateway-usage`.
 * @module
 */

import { Hono } from 'hono';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CODEX_DIR } from '../lib/constants.js';
import { createCachedFetch } from '../lib/cached-fetch.js';
import { fetchUsageStatus, findProviderWindows, pickWindows, type LimitWindow as GatewayWindow } from '../lib/gateway-usage.js';

const app = new Hono();

// ── Types ────────────────────────────────────────────────────────────

interface LimitWindow {
  used_percent: number;
  left_percent: number;
  resets_at: number | null;
  resets_at_formatted: string | null;
}

interface Credits {
  has_credits: boolean;
  unlimited: boolean;
  balance: number | null;
}

interface RateLimits {
  five_hour_limit: LimitWindow;
  weekly_limit: LimitWindow;
  credits: Credits;
  plan_type: string | null;
}

/** One quota window in the shape every limits source is turned into. */
interface PlanWindow {
  /** The label the source gave it, such as `5h` or `Week`. */
  label: string;
  used_percent: number;
  left_percent: number;
  /** Reset time in epoch milliseconds. */
  resets_at_epoch: number | null;
}

interface CodexLimitsResponse {
  available: boolean;
  source?: 'gateway' | 'api' | 'local';
  /** Why there are no limits. */
  error?: string;
  /** `no-source` when nothing here could have them (the panel hides the section); `error` when a source failed. */
  reason?: 'no-source' | 'error';
  /** Every window, in one shape for all sources. */
  windows?: PlanWindow[];
  five_hour_limit?: LimitWindow;
  weekly_limit?: LimitWindow;
  credits?: Credits;
  /** The plan name, as `plan` has it on the Claude route and as the panel reads it. */
  plan?: string | null;
  /** The same plan name, in the field older clients read. */
  plan_type?: string | null;
}

interface OpenAIUsageResponse {
  plan_type: string;
  rate_limit: {
    primary_window: { used_percent: number; reset_at: number };
    secondary_window: { used_percent: number; reset_at: number };
  };
  credits: { has_credits: boolean; unlimited: boolean; balance: string };
}

// ── Helpers ──────────────────────────────────────────────────────────

function formatTime(epoch: number): string {
  return new Date(epoch * 1000).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatDateTime(epoch: number): string {
  return new Date(epoch * 1000).toLocaleString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    day: '2-digit',
    month: 'short',
  });
}

function buildLimitWindow(usedPercent: number, resetAt: number | null, includeDate = false): LimitWindow {
  return {
    used_percent: usedPercent,
    left_percent: 100 - usedPercent,
    resets_at: resetAt,
    resets_at_formatted: resetAt
      ? (includeDate ? formatDateTime(resetAt) : formatTime(resetAt))
      : null,
  };
}

// ── Access token ─────────────────────────────────────────────────────

async function getAccessToken(): Promise<string | null> {
  try {
    const authPath = path.join(os.homedir(), CODEX_DIR, 'auth.json');
    try {
      await fs.promises.access(authPath);
    } catch {
      return null;
    }
    const authData = JSON.parse(await fs.promises.readFile(authPath, 'utf-8'));
    return authData?.tokens?.access_token || null;
  } catch {
    return null;
  }
}

// ── API fetch ────────────────────────────────────────────────────────

async function fetchFromAPI(token: string): Promise<RateLimits | null> {
  try {
    const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(`[codex-limits] API returned ${response.status}`);
      return null;
    }

    const data = (await response.json()) as OpenAIUsageResponse;
    const primary = data.rate_limit?.primary_window;
    const secondary = data.rate_limit?.secondary_window;

    return {
      five_hour_limit: buildLimitWindow(primary?.used_percent || 0, primary?.reset_at || null),
      weekly_limit: buildLimitWindow(secondary?.used_percent || 0, secondary?.reset_at || null, true),
      credits: {
        has_credits: data.credits?.has_credits || false,
        unlimited: data.credits?.unlimited || false,
        balance: data.credits?.balance ? parseFloat(data.credits.balance) : null,
      },
      plan_type: data.plan_type || null,
    };
  } catch (error) {
    console.error('[codex-limits] API fetch failed:', error);
    return null;
  }
}

// ── Local session fallback ───────────────────────────────────────────

async function parseLocalSessions(): Promise<RateLimits | null> {
  const codexDir = path.join(os.homedir(), CODEX_DIR, 'sessions');
  try {
    await fs.promises.access(codexDir);
  } catch {
    return null;
  }

  const sessionFiles: string[] = [];

  async function findJsonlFiles(dir: string) {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) await findJsonlFiles(fullPath);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) sessionFiles.push(fullPath);
      }
    } catch {
      /* ignore permission errors */
    }
  }

  await findJsonlFiles(codexDir);

  // Sort by mtime async, tolerating files deleted or inaccessible mid-scan
  const fileStats = (
    await Promise.all(
      sessionFiles.map(async (f) => {
        const st = await fs.promises.stat(f).catch(() => null);
        return st ? { file: f, mtime: st.mtime.getTime() } : null;
      }),
    )
  ).filter((entry): entry is { file: string; mtime: number } => entry !== null);
  fileStats.sort((a, b) => b.mtime - a.mtime);

  for (const { file: sessionFile } of fileStats.slice(0, 10)) {
    try {
      const lines = (await fs.promises.readFile(sessionFile, 'utf-8')).split('\n').filter(Boolean);

      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          if (
            entry.type !== 'event_msg' ||
            entry.payload?.type !== 'token_count' ||
            !entry.payload?.rate_limits
          ) continue;

          const rl = entry.payload.rate_limits;
          const primary = rl.primary || {};
          const secondary = rl.secondary || {};

          return {
            five_hour_limit: buildLimitWindow(primary.used_percent || 0, primary.resets_at || null),
            weekly_limit: buildLimitWindow(secondary.used_percent || 0, secondary.resets_at || null, true),
            credits: rl.credits || { has_credits: false, unlimited: false, balance: null },
            plan_type: rl.plan_type || null,
          };
        } catch { continue; }
      }
    } catch { continue; }
  }

  return null;
}

// ── Sources ──────────────────────────────────────────────────────────

/** Provider ids the Gateway may use for the ChatGPT / Codex plan. */
const OPENAI_PROVIDER_IDS = ['openai', 'openai-codex', 'codex'];

function toWindows(limits: RateLimits): PlanWindow[] {
  const windows: PlanWindow[] = [];
  const add = (label: string, w: LimitWindow | undefined) => {
    if (!w) return;
    windows.push({
      label,
      used_percent: w.used_percent,
      left_percent: w.left_percent,
      resets_at_epoch: typeof w.resets_at === 'number' ? w.resets_at * 1000 : null,
    });
  };
  add('5h', limits.five_hour_limit);
  add('Week', limits.weekly_limit);
  return windows;
}

/** The legacy response field for one Gateway window, which counts reset time in epoch seconds. */
function legacyWindow(w: GatewayWindow | undefined, includeDate = false): LimitWindow | undefined {
  if (!w) return undefined;
  return buildLimitWindow(w.used_percent, w.resets_at_epoch === null ? null : Math.floor(w.resets_at_epoch / 1000), includeDate);
}

/** The Codex CLI on this host, for a Gateway that reports no OpenAI windows. */
async function getLocalCodexLimits(): Promise<CodexLimitsResponse> {
  const token = await getAccessToken();
  if (token) {
    const apiLimits = await fetchFromAPI(token);
    if (apiLimits) return { available: true, source: 'api', windows: toWindows(apiLimits), plan: apiLimits.plan_type, ...apiLimits };
  }

  const localLimits = await parseLocalSessions();
  if (localLimits) return { available: true, source: 'local', windows: toWindows(localLimits), plan: localLimits.plan_type, ...localLimits };

  return { available: false, reason: 'no-source', error: 'No Codex data found' };
}

const getLocalCodexLimitsCached = createCachedFetch(getLocalCodexLimits, undefined, {
  isValid: (r) => r.available,
});

async function getCodexLimits(): Promise<CodexLimitsResponse> {
  const status = await fetchUsageStatus();
  const openai = findProviderWindows(status.providers, OPENAI_PROVIDER_IDS);
  if (openai) {
    const { short, week } = pickWindows(openai.windows);
    return {
      available: true,
      source: 'gateway',
      windows: openai.windows,
      five_hour_limit: legacyWindow(short),
      weekly_limit: legacyWindow(week, true),
      plan: openai.plan,
      plan_type: openai.plan,
    };
  }

  const local = await getLocalCodexLimitsCached();
  if (local.available) return local;

  // Nothing local either. A Gateway that failed (as opposed to one that simply has no OpenAI plan) is a reason worth showing.
  if (status.error && !status.unsupported) {
    return { available: false, reason: 'error', error: `The Gateway could not report plan limits: ${status.error}` };
  }
  return local;
}

// ── Route ────────────────────────────────────────────────────────────

app.get('/api/codex-limits', async (c) => {
  try {
    return c.json(await getCodexLimits());
  } catch (error) {
    console.error('Error fetching Codex limits:', error);
    return c.json({ available: false, error: 'Failed to fetch Codex limits' }, 500);
  }
});

export default app;
