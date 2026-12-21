/**
 * Usage, the pure part: the date range a `sessions.usage` request names, the report built
 * from Hermes session rows, and the `sessions.usage.logs` entries built from Hermes messages.
 *
 * Shapes follow OpenClaw's own answers (openclaw 2026.12.2: src/gateway/server-methods/usage.ts and
 * usage-date-range.ts, src/shared/usage-calendar.ts `createUsageAggregateAccumulator`,
 * src/infra/session-cost-usage-totals.ts), which the published protocol schema does not describe
 * (it has `SessionsUsageParams` only). Nerve reads `aggregates.byProvider[]`
 * (`provider`, `count`, `totals.{input, output, cacheRead, cacheWrite, totalTokens, totalCost,
 * missingCostEntries}`), `aggregates.messages.errors` and `cacheStatus.status`
 * (server/lib/gateway-usage.ts `parseSessionsUsage`), and `logs[].{timestamp, role}`
 * (server/lib/attention-activity.ts). A number Hermes does not know is left out, never written
 * as zero.
 */
import { invalidRequest } from '../protocol/frames.js';
import type { HermesMessageRow, HermesSession } from '../hermes/types.js';
import { epochMs, hasUsage, readSessionUsage, type SessionUsage } from '../hermes/usage.js';
import { mayBeClarifyTool, scrubAnswers } from '../mapping/transcript.js';

// ─── Date range ──────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
/** OpenClaw's own bound on a range (usage-date-range.ts MAX_USAGE_DAYS). */
const MAX_RANGE_DAYS = 36_600;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UTC_OFFSET_RE = /^UTC([+-])(\d{1,2})(?::([0-5]\d))?$/;
const RANGE_DAYS: Readonly<Record<string, number | 'all'>> = { all: 'all', '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
const DEFAULT_RANGE_DAYS = 30;

/** The calendar a request's dates are days of: an IANA time zone, or a fixed offset from UTC. */
export type UsageCalendar = { kind: 'zone'; timeZone: string } | { kind: 'offset'; minutes: number };

export interface UsageWindow {
  /** First and last millisecond the range covers, both inclusive. */
  startMs: number;
  endMs: number;
  startDate: string;
  endDate: string;
}

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

function parseDate(text: string): CivilDate | null {
  const match = DATE_RE.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

function formatDate(date: CivilDate): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

function shiftDate(date: CivilDate, days: number): CivilDate {
  const at = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

/** Whether this runtime knows an IANA time zone. */
export function isTimeZone(name: string): boolean {
  if (name.length === 0 || name.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function parseUtcOffset(text: string): number | null {
  const match = UTC_OFFSET_RE.exec(text);
  if (!match) return null;
  const minutes = (match[1] === '+' ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3] ?? '0'));
  return minutes >= -720 && minutes <= 840 ? minutes : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClock(ms: number, timeZone: string): { date: CivilDate; utcOfWall: number } {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    // Zones come from validated requests, but keep the memo bounded all the same
    if (formatters.size >= 64) formatters.clear();
    formatters.set(timeZone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const date = { year: parts.year, month: parts.month, day: parts.day };
  return { date, utcOfWall: Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) };
}

/** The calendar day `ms` falls on. */
export function dayOf(ms: number, calendar: UsageCalendar): string {
  if (calendar.kind === 'offset') {
    const at = new Date(ms + calendar.minutes * 60_000);
    return formatDate({ year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() });
  }
  return formatDate(wallClock(ms, calendar.timeZone).date);
}

/**
 * The first millisecond of a calendar day. In a zone, midnight is found from the zone's offset
 * just before and just after it; where a clock change skips midnight, the day starts at the first
 * instant it has.
 */
export function dayStart(date: CivilDate, calendar: UsageCalendar): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day);
  if (calendar.kind === 'offset') return wall - calendar.minutes * 60_000;
  const offsetAt = (ms: number) => wallClock(ms, calendar.timeZone).utcOfWall - (ms - (((ms % 1000) + 1000) % 1000));
  const candidates = [...new Set([wall - offsetAt(wall - DAY_MS / 2), wall - offsetAt(wall + DAY_MS / 2)])].sort((a, b) => a - b);
  const target = formatDate(date);
  return candidates.find((ms) => dayOf(ms, calendar) === target) ?? candidates[candidates.length - 1];
}

/** The host's own time zone (`mode: "gateway"`). */
export function hostCalendar(): UsageCalendar {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && isTimeZone(zone) ? { kind: 'zone', timeZone: zone } : { kind: 'offset', minutes: 0 };
}

type Params = Readonly<Record<string, unknown>>;

function optionalText(params: Params, key: string): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > 64) throw invalidRequest(`${key} must be a short string`);
  return value.trim() || undefined;
}

/**
 * The calendar of a request, as OpenClaw reads it (usage-date-range.ts `resolveDateInterpretation`):
 * `mode: "gateway"` is the host's zone; `mode: "specific"` is `timeZone`, else `utcOffset`; anything
 * else is UTC.
 */
export function calendarOf(params: Params): UsageCalendar {
  const mode = params.mode;
  if (mode !== undefined && mode !== null && mode !== 'utc' && mode !== 'gateway' && mode !== 'specific') {
    throw invalidRequest('mode must be utc, gateway or specific');
  }
  const timeZone = optionalText(params, 'timeZone');
  const utcOffset = optionalText(params, 'utcOffset');
  if (mode === 'gateway') return hostCalendar();
  if (mode !== 'specific') return { kind: 'offset', minutes: 0 };
  const offset = utcOffset === undefined ? null : parseUtcOffset(utcOffset);
  if (timeZone !== undefined) {
    if (isTimeZone(timeZone)) return { kind: 'zone', timeZone };
    if (offset !== null) return { kind: 'offset', minutes: offset };
    throw invalidRequest('invalid timeZone: expected a valid IANA time zone');
  }
  if (offset !== null) return { kind: 'offset', minutes: offset };
  if (utcOffset !== undefined) throw invalidRequest('invalid utcOffset: expected UTC-12:00 through UTC+14:00');
  return { kind: 'offset', minutes: 0 };
}

/**
 * The days a request covers, as OpenClaw counts them (usage-date-range.ts `resolveDateRange`):
 * `startDate` and `endDate` together, both inclusive; else `range` (`7d`, `30d`, `90d`, `1y` ending
 * today, or `all`); else the last 30 days.
 */
export function windowOf(params: Params, calendar: UsageCalendar, now = Date.now()): UsageWindow {
  const startText = optionalText(params, 'startDate');
  const endText = optionalText(params, 'endDate');
  if ((startText === undefined) !== (endText === undefined)) throw invalidRequest('startDate and endDate must be provided together');
  const range = params.range;
  if (range !== undefined && range !== null && (typeof range !== 'string' || !Object.hasOwn(RANGE_DAYS, range))) {
    throw invalidRequest('range must be 7d, 30d, 90d, 1y or all');
  }
  let start: CivilDate;
  let end: CivilDate;
  let all = false;
  if (startText !== undefined && endText !== undefined) {
    const s = parseDate(startText);
    const e = parseDate(endText);
    if (!s) throw invalidRequest('invalid startDate: expected a valid YYYY-MM-DD calendar date');
    if (!e) throw invalidRequest('invalid endDate: expected a valid YYYY-MM-DD calendar date');
    start = s;
    end = e;
  } else {
    end = parseDate(dayOf(now, calendar))!;
    const days = typeof range === 'string' ? RANGE_DAYS[range] : DEFAULT_RANGE_DAYS;
    all = days === 'all';
    start = days === 'all' ? end : shiftDate(end, 1 - days);
  }
  const startMs = all ? 0 : dayStart(start, calendar);
  const endMs = dayStart(shiftDate(end, 1), calendar) - 1;
  if (startMs > endMs) throw invalidRequest('startDate must not be after endDate');
  if (!all && endMs - startMs > MAX_RANGE_DAYS * DAY_MS) throw invalidRequest(`a usage range covers ${MAX_RANGE_DAYS} days at most`);
  return { startMs, endMs, startDate: formatDate(start), endDate: formatDate(end) };
}

// ─── Session records ─────────────────────────────────────────────────────────

/** What a usage report keeps of one Hermes session row: small, every field checked. */
export interface UsageRecord {
  id: string;
  title: string | null;
  source: string | null;
  parentId: string | null;
  endReason: string | null;
  startedMs: number;
  lastActiveMs: number;
  usage: SessionUsage;
}

const MAX_ID_LENGTH = 512;

function shortText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
}

/** A session row as a usage record, or null when it has no id or no start time to place it by. */
export function recordOf(session: Readonly<HermesSession>): UsageRecord | null {
  if (typeof session.id !== 'string' || session.id.length === 0 || session.id.length > MAX_ID_LENGTH) return null;
  const startedMs = epochMs(session.started_at);
  if (startedMs === null) return null;
  return {
    id: session.id,
    title: shortText(session.title, 256),
    source: shortText(session.source, 64),
    parentId: typeof session.parent_session_id === 'string' && session.parent_session_id.length <= MAX_ID_LENGTH ? session.parent_session_id : null,
    endReason: shortText(session.end_reason, 64),
    startedMs,
    lastActiveMs: Math.max(epochMs(session.last_active) ?? startedMs, startedMs),
    usage: readSessionUsage(session),
  };
}

// ─── The report ──────────────────────────────────────────────────────────────

/**
 * Token and cost totals, as OpenClaw's `CostUsageTotals` without the per-kind cost split (Hermes
 * keeps one cost per session). `totalCost` counts priced sessions only; `missingCostEntries`
 * counts the model calls of sessions Hermes has no price for, so Nerve says the total may be short.
 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
  missingCostEntries: number;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, totalCost: 0, missingCostEntries: 0 };
}

function addUsage(totals: UsageTotals, usage: SessionUsage): void {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.totalTokens += usage.totalTokens;
  if (usage.cost === null) totals.missingCostEntries += Math.max(1, usage.apiCalls);
  else totals.totalCost += usage.cost;
}

interface Grouped {
  count: number;
  totals: UsageTotals;
}

function group(map: Map<string, Grouped>, name: string, usage: SessionUsage): void {
  let entry = map.get(name);
  if (!entry) {
    entry = { count: 0, totals: emptyTotals() };
    map.set(name, entry);
  }
  entry.count += usage.apiCalls;
  addUsage(entry.totals, usage);
}

function byCostThenTokens<T extends { totals: UsageTotals }>(a: T, b: T): number {
  return b.totals.totalCost - a.totals.totalCost || b.totals.totalTokens - a.totals.totalTokens;
}

/**
 * The one row all usage is filed under, which Nerve lists as "Hermes" (src/features/dashboard/
 * usageWords.ts `providerName`) and bills per token (server/lib/gateway-usage.ts `billingFor`: it
 * has no plan, `usage.status` reports none).
 *
 * Usage is not split by model because nothing the sidecar reads says which model a turn ran on:
 * - a session row's `model` is the first model Hermes accounted for it and stays so whatever later
 *   turns run on (persistence/sqlite/conversation/_store/usage.py:166-176; "one row cannot represent
 *   mixed usage"), and turns change model freely (a model in each run body, `/model` in the CLI);
 * - message rows carry no model (gateway/platforms/api_server.py:2475-2478 `_message_response`);
 * - a run's `model` echoes the request (api_server_runs.py:894), and its served `runtime` came back
 *   empty from the gateway's own turn path (test/fixtures/usage-run-status.json);
 * - the per-model table (`session_model_usage`) is not in the API.
 * Filing a session under its recorded model put a whole conversation that alternated two models under
 * the first one. Nor is the split by billing provider known: the API returns no `billing_provider`.
 */
export const USAGE_BUCKET = 'hermes';

/** Whether a record counts in a window: Hermes files a session's usage on the day it started. */
export function inWindow(record: UsageRecord, window: Pick<UsageWindow, 'startMs' | 'endMs'>): boolean {
  return record.startedMs >= window.startMs && record.startedMs <= window.endMs;
}

export interface ReportOptions {
  agentId: string;
  /** The Nerve session key a record is listed under. */
  keyFor: (record: UsageRecord) => string;
  /** Session rows to list (OpenClaw: 50 unless asked). */
  limit: number;
  offset: number;
  /** Why the totals may be short, when they may be. */
  partial?: { reason: string; message: string };
  now?: number;
}

/**
 * A `sessions.usage` answer from usage records.
 *
 * All usage is one row, `USAGE_BUCKET` (no model or provider split: see there), and `byModel` is
 * empty. Only sessions that started inside the window count, the rule Hermes' own dashboard and
 * insights use (persistence/sqlite/conversation/usage_analytics.py:154-167 `daily_usage` and :185-198
 * `session_usage_totals`, `WHERE started_at > ?`; agent/insights.py through usage_analytics.py:41-42).
 * Nothing is said about errors: Hermes keeps no
 * error count per session, and an absent count reads as none in Nerve.
 */
export function buildUsageReport(records: readonly UsageRecord[], window: UsageWindow, options: ReportOptions): Record<string, unknown> {
  const counted = records.filter((r) => inWindow(r, window) && (hasUsage(r.usage) || r.usage.messages > 0));
  const totals = emptyTotals();
  const bucket = new Map<string, Grouped>();
  const channels = new Map<string, Grouped>();
  let messages = 0;
  let toolCalls = 0;
  for (const record of counted) {
    addUsage(totals, record.usage);
    messages += record.usage.messages;
    toolCalls += record.usage.toolCalls;
    if (!hasUsage(record.usage)) continue;
    group(bucket, USAGE_BUCKET, record.usage);
    group(channels, record.source ?? 'unknown', record.usage);
  }
  const sessions = [...counted]
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs || (a.id < b.id ? -1 : 1))
    .slice(options.offset, options.offset + options.limit)
    .map((record) => sessionRow(record, options));
  return {
    updatedAt: options.now ?? Date.now(),
    startDate: window.startDate,
    endDate: window.endDate,
    sessions,
    totals,
    aggregates: {
      sessionCount: counted.length,
      messages: { total: messages, toolCalls },
      byModel: [],
      byProvider: [...bucket].map(([provider, g]) => ({ provider, count: g.count, totals: g.totals })),
      byAgent: counted.length > 0 ? [{ agentId: options.agentId, totals }] : [],
      byChannel: [...channels].map(([channel, g]) => ({ channel, totals: g.totals })).sort(byCostThenTokens),
    },
    cacheStatus: { status: options.partial ? 'partial' : 'fresh' },
    ...(options.partial ? { partial: options.partial } : {}),
  };
}

function sessionRow(record: UsageRecord, options: ReportOptions): Record<string, unknown> {
  const totals = emptyTotals();
  addUsage(totals, record.usage);
  return {
    key: options.keyFor(record),
    ...(record.title ? { label: record.title } : {}),
    sessionId: record.id,
    updatedAt: record.lastActiveMs,
    agentId: options.agentId,
    ...(record.source ? { channel: record.source } : {}),
    usage: {
      ...totals,
      firstActivity: record.startedMs,
      lastActivity: record.lastActiveMs,
      messageCounts: { total: record.usage.messages, toolCalls: record.usage.toolCalls },
    },
  };
}

// ─── Logs ────────────────────────────────────────────────────────────────────

export interface UsageLogEntry {
  /** Epoch ms. */
  timestamp: number;
  role: 'user' | 'assistant' | 'tool';
  content: string;
}

/** OpenClaw cuts each entry's text here (session-cost-usage.ts `loadSessionLogs`). */
export const LOG_CONTENT_MAX = 2_000;

/** Cut text to `max` characters without splitting a surrogate pair, marking the cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content.slice(0, 64)) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') parts.push((part as { text: string }).text);
  }
  return parts.join('\n');
}

function toolName(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 128) : 'tool';
}

/**
 * One transcript row as a log entry, the way OpenClaw writes them: user, assistant and tool rows,
 * a tool call as `[Tool: name]`, a tool result after `[Tool: name]` and `[Tool Result]`. Hermes
 * keeps no token count or cost per row (`token_count: null`, test/fixtures/usage-messages.json), so
 * entries carry neither. Rows of other roles (`session_meta`) and rows with no text or time are left out.
 */
export function logEntryOf(row: Readonly<HermesMessageRow>, scrub?: (text: string) => string): UsageLogEntry | null {
  if (row.display_kind === 'hidden') return null;
  const role = row.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') return null;
  const timestamp = epochMs(row.timestamp);
  if (timestamp === null) return null;
  const parts: string[] = [];
  if (role === 'tool') parts.push(`[Tool: ${toolName(row.tool_name)}]`, '[Tool Result]');
  const rawText = textOf(row.content);
  const cleaned = role === 'tool' && scrub && mayBeClarifyTool(row.tool_name)
    ? scrubAnswers(rawText, scrub)
    : rawText;
  // Only a bounded head of a long text is looked at
  const text = cleaned.slice(0, LOG_CONTENT_MAX + 1).trim();
  if (text) parts.push(text);
  if (role === 'assistant' && Array.isArray(row.tool_calls)) {
    for (const call of row.tool_calls.slice(0, 64)) parts.push(`[Tool: ${toolName(call?.function?.name)}]`);
  }
  const content = parts.join('\n');
  if (!content) return null;
  return { timestamp, role, content: clip(content, LOG_CONTENT_MAX) };
}
