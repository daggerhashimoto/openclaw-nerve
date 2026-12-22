/**
 * Usage numbers from the OpenClaw Gateway.
 *
 * Spend comes from `sessions.usage` (token counts and OpenClaw's own cost
 * estimates, per provider, for a date range) and plan limits come from
 * `usage.status` (the plan and quota windows each provider reports). Both go
 * through the persistent RPC connection, so they work when Nerve and the
 * Gateway run on different hosts and read no local files.
 *
 * This file also holds the one rule that decides whether a provider is billed
 * per token or runs on a subscription plan ({@link billingFor}).
 * @module
 */

import { createCachedFetch } from './cached-fetch.js';
import { gatewayRpcCall } from './gateway-rpc.js';

// ── Ranges ───────────────────────────────────────────────────────────

export type UsageRange = 'today' | '7d' | '30d';

export const USAGE_RANGES: readonly UsageRange[] = ['today', '7d', '30d'];
export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

const RANGE_DAYS: Record<UsageRange, number> = { today: 1, '7d': 7, '30d': 30 };

export function isUsageRange(value: unknown): value is UsageRange {
  return typeof value === 'string' && (USAGE_RANGES as readonly string[]).includes(value);
}

/** True when `tz` names an IANA time zone this runtime knows. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** `YYYY-MM-DD` of `now` on the calendar of `tz`. */
export function calendarDate(now: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The first and last day of a range, both inclusive and ending today, the way
 * OpenClaw counts it (`30d` on Nov 30 is Nov 1 to Nov 30).
 */
export function rangeDates(range: UsageRange, tz: string, now = new Date()): { startDate: string; endDate: string } {
  const endDate = calendarDate(now, tz);
  return { startDate: shiftDate(endDate, -(RANGE_DAYS[range] - 1)), endDate };
}

// ── Billing rule ─────────────────────────────────────────────────────

export type Billing = 'per-token' | 'subscription';

/** Provider ids that OpenClaw reports under one plan in `usage.status`. */
const PLAN_ALIASES: Record<string, string> = {
  'openai-codex': 'openai',
  codex: 'openai',
};

function planKey(provider: string): string {
  return PLAN_ALIASES[provider] ?? provider;
}

/**
 * Whether a provider is billed per token or covered by a subscription plan.
 *
 * OpenClaw has no field for this: neither `sessions.usage` nor `usage.status`
 * says how a credential is billed, and its own chat composer decides from the
 * credential the session used, which Nerve cannot see. Its documented rules
 * are that CLI runtimes (`claude-cli`, `codex-cli`, ...) reuse the login of a
 * CLI subscription and show tokens only, and that a provider with a plan
 * credential keeps the subscription display even when an API key sits beside
 * it. This follows both:
 *
 *  - an id ending in `-cli` is a CLI runtime, so a subscription;
 *  - a provider that `usage.status` reports with a plan and at least one quota
 *    window has a plan credential, so a subscription;
 *  - everything else is billed per token.
 *
 * Subscription providers keep their tokens and an API-equivalent estimate, but
 * their estimate stays out of the spend total.
 */
export function billingFor(provider: string, planProviders: ReadonlySet<string>): Billing {
  if (provider.endsWith('-cli')) return 'subscription';
  return planProviders.has(planKey(provider)) ? 'subscription' : 'per-token';
}

// ── Errors ───────────────────────────────────────────────────────────

/** True for the error an older Gateway answers when it lacks the method. */
export function isUnsupportedMethodError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unknown method|method not found|unsupported method|not implemented/i.test(message);
}

// ── Plans and limits (usage.status) ──────────────────────────────────

export interface LimitWindow {
  /** The Gateway's label, such as `5h` or `Week`. */
  label: string;
  used_percent: number;
  left_percent: number;
  /** Reset time in epoch milliseconds, or null when the provider gave none. */
  resets_at_epoch: number | null;
}

export interface ProviderPlan {
  provider: string;
  displayName: string;
  plan: string | null;
  windows: LimitWindow[];
  /** The Gateway asked this provider and got an error instead of windows. */
  failed?: true;
}

export interface UsageStatusResult {
  providers: ProviderPlan[];
  /** Why `usage.status` gave nothing; absent when it answered. */
  error?: string;
  /** The Gateway has no `usage.status` method (an older OpenClaw). */
  unsupported?: boolean;
}

const STATUS_TIMEOUT_MS = 12_000;
const STATUS_TTL_MS = 60_000;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegative(value: unknown): number {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : 0;
}

/**
 * Pick the fields Nerve shows out of `usage.status`. The Gateway also sends the
 * account's email address and balances; those are left behind on purpose, so
 * nothing but this allowlist can reach the browser.
 */
export function parseUsageStatus(payload: unknown): ProviderPlan[] {
  const rows = (payload as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(rows)) return [];

  const out: ProviderPlan[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.provider !== 'string' || !r.provider) continue;

    const windows: LimitWindow[] = [];
    for (const w of Array.isArray(r.windows) ? r.windows : []) {
      if (!w || typeof w !== 'object') continue;
      const win = w as Record<string, unknown>;
      const used = finiteNumber(win.usedPercent);
      if (used === null || typeof win.label !== 'string') continue;
      const clamped = Math.min(100, Math.max(0, used));
      windows.push({
        label: win.label,
        used_percent: clamped,
        left_percent: 100 - clamped,
        resets_at_epoch: finiteNumber(win.resetAt),
      });
    }

    out.push({
      provider: r.provider,
      displayName: typeof r.displayName === 'string' && r.displayName ? r.displayName : r.provider,
      plan: typeof r.plan === 'string' && r.plan ? r.plan : null,
      windows,
      ...(windows.length === 0 && typeof r.error === 'string' && r.error ? { failed: true as const } : {}),
    });
  }
  return out;
}

/** Providers that have shown windows since the server started. */
const shownPlans = new Set<string>();

async function loadUsageStatus(): Promise<UsageStatusResult> {
  try {
    const payload = await gatewayRpcCall('usage.status', {}, STATUS_TIMEOUT_MS);
    const providers = parseUsageStatus(payload);
    for (const p of providers) if (p.windows.length > 0) shownPlans.add(p.provider);
    return { providers };
  } catch (err) {
    return {
      providers: [],
      error: err instanceof Error ? err.message : 'usage.status failed',
      unsupported: isUnsupportedMethodError(err),
    };
  }
}

let usageStatusFetch = createCachedFetch(loadUsageStatus, STATUS_TTL_MS, { isValid: (r) => !r.error });

/**
 * The Gateway's per-provider plans and quota windows. Never throws: a failure
 * comes back as `error`, and is retried after 30 s. The Gateway caches this for
 * a minute itself, so the cache here matches it.
 */
export function fetchUsageStatus(): Promise<UsageStatusResult> {
  return usageStatusFetch();
}

/** Forget the cached `usage.status` answer (tests). */
export function resetUsageStatusCache(): void {
  shownPlans.clear();
  usageStatusFetch = createCachedFetch(loadUsageStatus, STATUS_TTL_MS, { isValid: (r) => !r.error });
}

/** The first provider among `ids` that `usage.status` reports with quota windows. */
export function findProviderWindows(providers: readonly ProviderPlan[], ids: readonly string[]): ProviderPlan | null {
  for (const id of ids) {
    const found = providers.find((p) => p.provider === id && p.windows.length > 0);
    if (found) return found;
  }
  return null;
}

/**
 * Whether a provider that has shown windows before now answers with an error: its limits are late,
 * not gone. One that never had any (an API key has no plan) stays "no source".
 */
export function planLimitsLate(providers: readonly ProviderPlan[], ids: readonly string[]): boolean {
  return providers.some((p) => ids.includes(p.provider) && p.failed === true && shownPlans.has(p.provider));
}

const SHORT_WINDOW = /^(5\s*-?\s*h|five|session)/i;
const WEEK_WINDOW = /^(week|7\s*-?\s*d)/i;

/** The session (5 hour) and weekly windows among a provider's windows, by their labels. */
export function pickWindows(windows: readonly LimitWindow[]): { short?: LimitWindow; week?: LimitWindow } {
  return {
    short: windows.find((w) => SHORT_WINDOW.test(w.label)),
    week: windows.find((w) => WEEK_WINDOW.test(w.label)),
  };
}

/** Providers `usage.status` reports with a plan and at least one quota window. */
export function planProviderIds(providers: readonly ProviderPlan[]): Set<string> {
  return new Set(providers.filter((p) => p.plan && p.windows.length > 0).map((p) => planKey(p.provider)));
}

// ── Spend (sessions.usage) ───────────────────────────────────────────

export interface UsageEntry {
  source: string;
  /** OpenClaw's estimate for this provider, in dollars. */
  cost: number;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Set only by the file scan; the Gateway counts errors for the whole fleet. */
  errorCount?: number;
  billing: Billing;
  /** Messages OpenClaw had no price for. Their cost counts as zero. */
  missingCostEntries: number;
}

export interface UsageReport {
  /** `gateway` for `sessions.usage`, `files` for the legacy transcript scan. */
  source: 'gateway' | 'files';
  /** `all` for the transcript scan, which has no date range. */
  range: UsageRange | 'all';
  startDate?: string;
  endDate?: string;
  /** Spend billed per token, in dollars. This is what the top bar shows. */
  totalCost: number;
  /** What subscription providers would have cost at API prices. Not billed. */
  subscriptionEstimate: number;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalMessages: number;
  /** Errors across the fleet; the Gateway has no per-provider count. */
  totalErrors?: number;
  entries: UsageEntry[];
  /** The totals may be short: OpenClaw is still refreshing, or some messages have no price. */
  incomplete: boolean;
  /** OpenClaw's cache state (`fresh`, `refreshing`, `partial`, `stale`). */
  cacheStatus?: string;
  /** Unpriced messages among the per-token providers. */
  missingCostEntries: number;
}

export type UsageRow = Omit<UsageEntry, 'billing'>;

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Providers that only record OpenClaw's own delivery notes, with no model behind them. */
const SYNTHETIC_PROVIDERS = new Set(['openclaw']);

/** Group rows into a report: classify billing, then total the spend that is billed. */
export function assembleReport(
  rows: readonly UsageRow[],
  planProviders: ReadonlySet<string>,
  meta: Pick<UsageReport, 'source' | 'range' | 'startDate' | 'endDate' | 'totalErrors' | 'cacheStatus'>,
): UsageReport {
  const entries: UsageEntry[] = rows
    .filter((row) => !SYNTHETIC_PROVIDERS.has(row.source))
    .map((row) => ({ ...row, cost: round4(row.cost), billing: billingFor(row.source, planProviders) }))
    .sort((a, b) => b.cost - a.cost);

  const perToken = entries.filter((e) => e.billing === 'per-token');
  const subscription = entries.filter((e) => e.billing === 'subscription');
  const missingCostEntries = perToken.reduce((sum, e) => sum + e.missingCostEntries, 0);
  const cacheNotReady = meta.cacheStatus !== undefined && meta.cacheStatus !== 'fresh';

  return {
    ...meta,
    totalCost: round4(perToken.reduce((sum, e) => sum + e.cost, 0)),
    subscriptionEstimate: round4(subscription.reduce((sum, e) => sum + e.cost, 0)),
    totalInput: entries.reduce((sum, e) => sum + e.inputTokens, 0),
    totalOutput: entries.reduce((sum, e) => sum + e.outputTokens, 0),
    totalCacheRead: entries.reduce((sum, e) => sum + e.cacheReadTokens, 0),
    totalMessages: entries.reduce((sum, e) => sum + e.messageCount, 0),
    entries,
    incomplete: cacheNotReady || missingCostEntries > 0,
    missingCostEntries,
  };
}

/** Read the per-provider rows out of a `sessions.usage` response. Throws when the shape is not one. */
export function parseSessionsUsage(payload: unknown): { rows: UsageRow[]; totalErrors: number; cacheStatus?: string } {
  const body = payload as {
    aggregates?: { byProvider?: unknown; messages?: { errors?: unknown } };
    cacheStatus?: { status?: unknown };
  } | null;
  if (!body?.aggregates || typeof body.aggregates !== 'object') {
    throw new Error('Unexpected sessions.usage response from the Gateway');
  }
  // A range with no activity may leave the list out.
  const byProvider = Array.isArray(body.aggregates.byProvider) ? body.aggregates.byProvider : [];

  const rows: UsageRow[] = [];
  for (const item of byProvider) {
    const p = item as { provider?: unknown; count?: unknown; totals?: Record<string, unknown> } | null;
    if (!p || typeof p.provider !== 'string' || !p.provider) continue;
    const t = p.totals ?? {};
    rows.push({
      source: p.provider,
      cost: nonNegative(t.totalCost),
      messageCount: nonNegative(p.count),
      inputTokens: nonNegative(t.input),
      outputTokens: nonNegative(t.output),
      cacheReadTokens: nonNegative(t.cacheRead),
      cacheWriteTokens: nonNegative(t.cacheWrite),
      totalTokens: nonNegative(t.totalTokens),
      missingCostEntries: nonNegative(t.missingCostEntries),
    });
  }

  return {
    rows,
    totalErrors: nonNegative(body?.aggregates?.messages?.errors),
    cacheStatus: typeof body?.cacheStatus?.status === 'string' ? body.cacheStatus.status : undefined,
  };
}

/** The Gateway answers within 15 s or says the report is unavailable; this leaves room for that. */
const SESSIONS_USAGE_TIMEOUT_MS = 20_000;

/**
 * OpenClaw's report in its short form, `overview`: the same totals, summed in its database, and with
 * what sessions deleted since have spent. The long form reads every session one by one, which is up to
 * 15 seconds of work for a month and then often a partial answer. An OpenClaw from before the short
 * form, and the Hermes sidecar, refuse the field by its name; they get the request without it.
 */
async function readSessionsUsage(params: Record<string, unknown>): Promise<unknown> {
  try {
    return await gatewayRpcCall('sessions.usage', { ...params, projection: 'overview' }, SESSIONS_USAGE_TIMEOUT_MS);
  } catch (err) {
    if (!(err instanceof Error && /\bprojection\b/.test(err.message))) throw err;
    return gatewayRpcCall('sessions.usage', params, SESSIONS_USAGE_TIMEOUT_MS);
  }
}

/**
 * Spend for one range across every agent. Throws the Gateway's error, which
 * {@link isUnsupportedMethodError} tells apart from a failure worth reporting.
 */
export async function fetchUsageReport(range: UsageRange, tz: string): Promise<UsageReport> {
  const { startDate, endDate } = rangeDates(range, tz);
  const [payload, status] = await Promise.all([
    readSessionsUsage({ agentScope: 'all', startDate, endDate, mode: 'specific', timeZone: tz }),
    fetchUsageStatus(),
  ]);

  const { rows, totalErrors, cacheStatus } = parseSessionsUsage(payload);
  return assembleReport(rows, planProviderIds(status.providers), {
    source: 'gateway',
    range,
    startDate,
    endDate,
    totalErrors,
    cacheStatus,
  });
}
