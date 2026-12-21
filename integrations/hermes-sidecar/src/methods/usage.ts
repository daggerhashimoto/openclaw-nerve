/**
 * Usage: `sessions.usage`, `sessions.usage.logs`, `usage.status`.
 *
 * Hermes v1.0.0 keeps token and cost totals per session row (src/hermes/usage.ts says what each
 * column means) and no usage route of its own, so:
 *
 * - `sessions.usage` reads the session list with `include_children=true` (each compression segment,
 *   fork and delegate run as its own row, each with its own totals: captured from Hermes v1.0.0 at
 *   commit 2e0157dd on 2026-12-09, test/fixtures/usage-sessions-list-children.json; without
 *   children Hermes shows a rotated conversation as its tip carrying the root's totals,
 *   usage-sessions-list-rotated.json) and totals the sessions that started in the requested days
 *   (usageReport.ts says why the start day).
 *   The list comes newest activity first (gateway/platforms/api_server.py:2533-2539,
 *   `SessionOrder.LAST_ACTIVE`), so the read stops at the first page with nothing active since the
 *   range began: a poll reads the recent part of the list, not every session. The read is cached
 *   for a moment (Nerve asks for several ranges and polls), and capped; a capped report says it
 *   may be short.
 * - A cost Hermes has no price for is unknown, not zero: those sessions' model calls are counted
 *   as entries with no price, which Nerve reports as "totals may be short" (server/lib/
 *   gateway-usage.ts `assembleReport`, src/features/dashboard/TokenUsage.tsx `incompleteNote`).
 * - `sessions.usage.logs` is the newest transcript rows of one conversation, for the Desk's
 *   hourly activity (server/lib/attention-activity.ts), with no tokens or cost: Hermes keeps none
 *   per message.
 * - `usage.status` answers with no providers: Hermes has no notion of plan limits or quota
 *   windows. That is OpenClaw's own answer when no provider has a plan credential
 *   (models-auth-status-usage-cache.ts `loadUsageStatusStaleWhileRevalidate`), which Nerve caches
 *   for a minute and shows as no plan limits; an unknown method would be retried every 30 s.
 */
import { isSessionGone } from '../core/sessionDirectory.js';
import type { HermesMessageRow } from '../hermes/types.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalInteger, optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import {
  buildUsageReport,
  calendarOf,
  clip,
  logEntryOf,
  recordOf,
  windowOf,
  type UsageLogEntry,
  type UsageRecord,
  type UsageWindow,
} from './usageReport.js';

export const settings = defineSettings('usage', (read) => ({
  /** How long a read of Hermes' session list answers usage requests (0: every request reads again). */
  cacheMs: read.integer('HERMES_SIDECAR_USAGE_CACHE_MS', { default: 30_000, min: 0, max: 600_000 }),
  /** The most Hermes sessions one usage read takes in; past it the report says it may be short. */
  maxSessions: read.integer('HERMES_SIDECAR_USAGE_MAX_SESSIONS', { default: 5_000, min: 200, max: 50_000 }),
}));

type UsageSettings = ReturnType<typeof settings.parse>;

/** Hermes lists 200 sessions at most per call (api_server.py:2523). */
const LIST_PAGE = 200;
/** Hermes caps the list offset here (api_server.py:2524). */
const LIST_OFFSET_MAX = 1_000_000;
/** OpenClaw lists 50 session rows unless asked (usage.ts `sessions.usage`). */
const DEFAULT_SESSION_ROWS = 50;
const MAX_SESSION_ROWS = 1_000;
/** Compression segments a key's usage follows back (each one a Hermes call, and one more to tell a cut chain from one that ends there). */
const MAX_CHAIN = 8;

/** `SessionsUsageParams` fields that filter or project in ways the sidecar does not offer: refused, never ignored. */
const UNSUPPORTED_PARAMS = ['creatorKey', 'projection', 'query', 'selectedDays', 'selectedHours', 'selectedSessions', 'recentKeys', 'sort', 'sortDirection'] as const;
/** Every field `SessionsUsageParams` has (additionalProperties: false in the published schema). */
const KNOWN_PARAMS = new Set<string>([
  'key', 'agentId', 'agentScope', 'startDate', 'endDate', 'mode', 'range', 'groupBy', 'includeHistorical', 'utcOffset',
  'timeZone', 'limit', 'offset', 'includeContextWeight', ...UNSUPPORTED_PARAMS,
]);

// ─── Reading Hermes' session list ────────────────────────────────────────────

interface Listing {
  at: number;
  /** Every session active since this time (ms) is in `records`, unless `truncated`. */
  fromMs: number;
  records: UsageRecord[];
  truncated: boolean;
}

/**
 * Walk Hermes' session list, newest activity first, until a page has nothing active since
 * `fromMs`, the list ends, or `maxSessions` are in. Rows repeat across pages (Hermes adds every
 * pinned session past each page's window, api_server.py:2534-2539 and :2564-2569; activity can
 * move a row between reads), so they are kept once by id; a repeat says nothing about recency.
 * Hermes' `has_more` counts the unpinned rows of its window only (persistence/sqlite/conversation/
 * _store/sessions.py:1436-1461), so a full window is read on from even when it says there is no more.
 * Once full, a session the range could hold makes the listing `truncated`; older ones do not.
 */
export async function readListing(ctx: SidecarContext, fromMs: number, maxSessions: number): Promise<Listing> {
  const records = new Map<string, UsageRecord>();
  let truncated = false;
  for (let offset = 0; offset <= LIST_OFFSET_MAX; offset += LIST_PAGE) {
    const { sessions, hasMore } = await ctx.hermes.sessions.list({ limit: LIST_PAGE, offset, includeChildren: true });
    let recent = false;
    for (const session of sessions) {
      const record = recordOf(session);
      if (!record) continue;
      const seen = records.has(record.id);
      const active = record.lastActiveMs >= fromMs;
      if (active && (!seen || session.pinned !== true)) recent = true;
      if (seen) continue;
      if (records.size >= maxSessions) {
        // Full: only a session the range could hold makes the report short
        if (active) {
          truncated = true;
          break;
        }
        continue;
      }
      records.set(record.id, record);
    }
    if (truncated || (!hasMore && sessions.length < LIST_PAGE) || !recent || sessions.length === 0) break;
  }
  return { at: Date.now(), fromMs, records: [...records.values()], truncated };
}

/** One sidecar's cached listing, and the read under way. */
class UsageListings {
  private cached: Listing | null = null;
  private pending: { fromMs: number; promise: Promise<Listing> } | null = null;
  private readonly ctx: SidecarContext;
  private readonly settings: UsageSettings;

  constructor(ctx: SidecarContext, usageSettings: UsageSettings) {
    this.ctx = ctx;
    this.settings = usageSettings;
  }

  /** A listing that covers every session active since `fromMs`. */
  get(fromMs: number): Promise<Listing> {
    const cached = this.cached;
    if (cached && Date.now() - cached.at < this.settings.cacheMs && cached.fromMs <= fromMs) return Promise.resolve(cached);
    if (this.pending && this.pending.fromMs <= fromMs) return this.pending.promise;
    const promise = readListing(this.ctx, fromMs, this.settings.maxSessions).then((listing) => {
      // A shallower read that ends late does not replace a deeper one still fresh
      const kept = this.cached;
      const keep = kept && Date.now() - kept.at < this.settings.cacheMs && kept.fromMs < listing.fromMs;
      if (this.settings.cacheMs > 0 && !keep) this.cached = listing;
      return listing;
    });
    const pending = { fromMs, promise };
    this.pending = pending;
    void promise.finally(() => {
      if (this.pending === pending) this.pending = null;
    }).catch(() => {});
    return promise;
  }

  clear(): void {
    this.cached = null;
    this.pending = null;
  }
}

const listings = new WeakMap<SidecarContext, UsageListings>();

function listingsOf(ctx: SidecarContext): UsageListings {
  let found = listings.get(ctx);
  if (!found) {
    found = new UsageListings(ctx, ctx.settings.get(settings));
    listings.set(ctx, found);
  }
  return found;
}

// ─── sessions.usage ──────────────────────────────────────────────────────────

/** The key a usage row is listed under: the conversation's own key when the sidecar maps it, else the direct key Hermes' id gets. */
function keyFor(ctx: SidecarContext, record: UsageRecord): string {
  return ctx.state.sessionByHermesId(record.id)?.key ?? ctx.keys.directKeyFor(record.id);
}

/**
 * The records of one conversation: its current Hermes session, and the compression segments
 * before it (a parent that ended with `end_reason: "compression"`; a fork's parent ended
 * `branched` and is another conversation). Captured from Hermes v1.0.0 at commit 2e0157dd on
 * 2026-12-09: test/fixtures/usage-sessions-list-children.json.
 *
 * Each segment started before the one that continues it (the same capture: the root at
 * 1796852204.6, then 1796852245.8 and 1796852245.9), so once a segment started before `fromMs`,
 * none before it can count, and the walk stops. `MAX_CHAIN` segments at most are read; when one
 * more segment of the conversation exists and could fall in the range, `cut` says the totals may
 * be short.
 */
async function conversationRecords(ctx: SidecarContext, key: string, fromMs: number): Promise<{ records: UsageRecord[]; cut: boolean }> {
  const records: UsageRecord[] = [];
  if (!ctx.keys.owns(key)) return { records, cut: false };
  const entry = await ctx.directory.resolve(key);
  if (!entry?.sessionId) return { records, cut: false };
  let id: string | null = entry.sessionId;
  for (let hop = 0; id && hop <= MAX_CHAIN; hop += 1) {
    let session;
    try {
      session = await ctx.hermes.sessions.get(id);
    } catch (err) {
      if (isSessionGone(err)) break;
      throw err;
    }
    // A segment before the first one counts only when it was cut by compression
    if (hop > 0 && session.end_reason !== 'compression') break;
    const record = recordOf(session);
    if (!record || records.some((r) => r.id === record.id)) break;
    // One past the bound: read only to tell whether the chain goes on into the range
    if (hop === MAX_CHAIN) return { records, cut: record.startedMs >= fromMs };
    records.push(record);
    if (record.startedMs < fromMs) break;
    id = record.parentId;
  }
  return { records, cut: false };
}

function emptyWindowReport(ctx: SidecarContext, window: UsageWindow): Record<string, unknown> {
  return buildUsageReport([], window, { agentId: ctx.agentId, keyFor: (r) => keyFor(ctx, r), limit: 0, offset: 0 });
}

const sessionsUsage: Handler = async (params, ctx) => {
  for (const name of Object.keys(params)) {
    if (!KNOWN_PARAMS.has(name)) throw invalidRequest(`unexpected property ${name.slice(0, 64)}`);
  }
  for (const name of UNSUPPORTED_PARAMS) {
    if (params[name] !== undefined && params[name] !== null) {
      throw invalidRequest(`${name} is not supported by the Hermes sidecar: Hermes keeps usage per session only`);
    }
  }
  // Accepted and needed nowhere: Hermes has no session families to group, and no context weight
  if (params.groupBy !== undefined && params.groupBy !== 'instance' && params.groupBy !== 'family') throw invalidRequest('groupBy must be instance or family');
  for (const name of ['includeHistorical', 'includeContextWeight'] as const) {
    if (params[name] !== undefined && typeof params[name] !== 'boolean') throw invalidRequest(`${name} must be a boolean`);
  }
  const key = params.key === undefined || params.key === null ? undefined : ctx.keys.check(params.key, 'key');
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  const agentScope = params.agentScope;
  if (agentScope !== undefined && agentScope !== null && agentScope !== 'all') throw invalidRequest('agentScope must be all');
  if (agentScope === 'all' && (agentId || key)) throw invalidRequest('agentScope=all cannot be combined with key or agentId');
  const limit = Math.min(optionalInteger(params, 'limit', { min: 1 }) ?? DEFAULT_SESSION_ROWS, MAX_SESSION_ROWS);
  const offset = optionalInteger(params, 'offset', { min: 0, max: LIST_OFFSET_MAX }) ?? 0;
  const calendar = calendarOf(params);
  const window = windowOf(params, calendar);

  // Another agent has no sessions here
  if (agentId && agentId !== ctx.agentId) return emptyWindowReport(ctx, window);

  let records: UsageRecord[];
  let partial: { reason: string; message: string } | undefined;
  if (key) {
    const conversation = await conversationRecords(ctx, key, window.startMs);
    records = conversation.records;
    if (conversation.cut) {
      partial = { reason: 'chain-limit', message: `Only the newest ${MAX_CHAIN} compression segments of this conversation were read; totals may be short.` };
    }
  } else {
    const listing = await listingsOf(ctx).get(window.startMs);
    records = listing.records;
    if (listing.truncated) {
      const maxSessions = ctx.settings.get(settings).maxSessions;
      partial = { reason: 'session-limit', message: `Only the ${maxSessions} most recently active Hermes sessions were read; totals may be short.` };
    }
  }
  return buildUsageReport(records, window, {
    agentId: ctx.agentId,
    keyFor: (record) => keyFor(ctx, record),
    limit,
    offset,
    ...(partial ? { partial } : {}),
  });
};

// ─── sessions.usage.logs ─────────────────────────────────────────────────────

/** OpenClaw: 200 entries unless asked, 1000 at most (usage.ts `sessions.usage.logs`). */
const DEFAULT_LOGS = 200;
const MAX_LOGS = 1_000;
/** Hermes returns 500 messages at most per page (api_server_store.py:137). */
const MESSAGE_PAGE = 500;
/**
 * Rows read for one answer: four per entry asked for, and at least two pages. Rows that are not
 * entries are few: a `session_meta` row after a turn's first reply (one in the 13 rows of
 * test/fixtures/messages-default.json), and an empty hidden row or two where a run was stopped. So
 * a real transcript gives its entries well inside this.
 */
const logRowsFor = (limit: number) => Math.max(2 * MESSAGE_PAGE, 4 * limit);
/** Text kept across one answer; older entries past it keep their time and role, with their text cut. */
const LOGS_TEXT_BUDGET = 1_000_000;

const sessionsUsageLogs: Handler = async (params, ctx) => {
  const key = ctx.keys.check(params.key, 'key');
  const limit = Math.min(optionalInteger(params, 'limit', { min: 1 }) ?? DEFAULT_LOGS, MAX_LOGS);
  if (!ctx.keys.owns(key)) return { logs: [] };
  const entry = await ctx.directory.resolve(key);
  if (!entry?.sessionId) return { logs: [] };

  // Newest first while collecting; rows of other roles (`session_meta` after each turn) are skipped.
  // Fewer entries than asked tells Nerve it saw the whole transcript (server/lib/attention-activity.ts
  // counts the hours before a full page's oldest entry as unknown, and those of a shorter one as
  // quiet), so a read the row bound stops short fails instead of answering short.
  const newest: UsageLogEntry[] = [];
  let cursor: string | null = null;
  const pageSize = Math.min(MESSAGE_PAGE, Math.ceil(limit * 1.5) + 10);
  const maxRows = logRowsFor(limit);
  const maxPages = Math.ceil(maxRows / pageSize) + 2;
  let scanned = 0;
  for (let page = 0; ; page += 1) {
    let rows: HermesMessageRow[];
    let hasMore: boolean;
    try {
      const read = await ctx.hermes.sessions.messages(entry.sessionId, { limit: Math.min(pageSize, maxRows - scanned), beforeCursor: cursor });
      rows = read.rows;
      hasMore = read.hasMore;
      cursor = read.nextCursor;
    } catch (err) {
      // A conversation Hermes deleted has nothing to show, whatever pages came before: the part
      // read would answer as the whole transcript
      if (isSessionGone(err)) return { logs: [] };
      throw err;
    }
    scanned += rows.length;
    for (let i = rows.length - 1; i >= 0 && newest.length < limit; i -= 1) {
      const logEntry = logEntryOf(rows[i], ctx.scrub);
      if (logEntry) newest.push(logEntry);
    }
    if (newest.length >= limit || !hasMore || !cursor || rows.length === 0) break;
    if (scanned >= maxRows || page + 1 >= maxPages) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, `the newest ${scanned} transcript rows hold ${newest.length} entries, fewer than the ${limit} asked for; ask for fewer`);
    }
  }

  let budget = LOGS_TEXT_BUDGET;
  for (const logEntry of newest) {
    if (logEntry.content.length > budget) logEntry.content = clip(logEntry.content, Math.max(budget, 0));
    budget -= logEntry.content.length;
  }
  return { logs: newest.reverse() };
};

// ─── usage.status ────────────────────────────────────────────────────────────

const usageStatus: Handler = () => ({ updatedAt: Date.now(), providers: [] });

export const group = defineGroup({
  name: 'usage',
  settings,
  handlers: {
    'sessions.usage': sessionsUsage,
    'sessions.usage.logs': sessionsUsageLogs,
    'usage.status': usageStatus,
  },
  attach: (ctx) => {
    const own = listingsOf(ctx);
    return () => {
      own.clear();
      listings.delete(ctx);
    };
  },
});
