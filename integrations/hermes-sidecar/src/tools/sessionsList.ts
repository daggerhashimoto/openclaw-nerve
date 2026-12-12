/**
 * `sessions_list`: the sessions `sessions.list` holds, as OpenClaw 2026.12.2's tool lists them
 * (`createSessionsListTool`): `{count, sessions, hasMore, nextOffset?, limitApplied,
 * truncationReason?}`, 100 rows by default and 200 at most, the result kept within 64 KiB.
 *
 * Nerve reads `details.sessions` (server/routes/gateway.ts session-info and session-patch, with
 * `{activeMinutes: 1440, limit: 200}`) and picks, by `key` or `sessionKey`, the row of the session
 * it shows: `model`, `modelProvider`, and `thinking` or `thinkingLevel`. OpenClaw's tool row has
 * `model` only; the sidecar also passes on the row's `modelProvider` and `thinkingLevel` when
 * `sessions.list` has them, because those are the fields Nerve reads. Keys are full session keys:
 * OpenClaw shows the caller's main session as `main`, but Nerve looks a session up by its full key.
 *
 * Filters: `limit`, `offset`, `activeMinutes`, `agentId`, `label` (exact), `search` (key, label,
 * title or session id, any case), `kinds`, `excludeSubagents`, `activeOnly`. What the sidecar
 * cannot list (archived sessions, owners and creators, projects, groups, pins, boards, previews)
 * is refused by name rather than answered as if it had been applied.
 */
import type { SidecarContext } from '../methods/context.js';
import { parseModelRef } from '../mapping/models.js';
import type { ToolHandler } from './invoke.js';
import { booleanArg, integerArg, jsonResult, listRows, num, refuseArgs, runStatusOf, str, stringArg, ToolInputError, type Row, type ToolArgs } from './results.js';

/** OpenClaw's SESSIONS_LIST_MAX_RESULT_BYTES. */
export const LIST_MAX_BYTES = 65_536;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const KINDS = ['main', 'group', 'cron', 'hook', 'node', 'other'] as const;

/**
 * OpenClaw's list kind for a row: the agent's main conversation is `main`, a Hermes cron run's
 * session is `cron`, the rest are `other`. A cron run is an ordinary session with `source: "cron"`
 * (hermes_cli/web_routers/cron.py:528), which `sessions.list` keeps in the row's `channel`. The
 * crons group (HS-03) also gives these sessions keys of their own, `agent:<agent>:cron:…`, as
 * OpenClaw names its cron sessions: such a key is a cron run whatever the row says of its source.
 * Cron runs are listed, as OpenClaw's tool lists its cron sessions.
 */
export function kindOf(ctx: SidecarContext, row: Row): string {
  const key = row.key as string;
  if (ctx.keys.isMain(key)) return 'main';
  if (key.startsWith(`agent:${ctx.agentId}:cron:`) || str(row, 'channel') === 'cron') return 'cron';
  return 'other';
}

/** The parent a row names: `parentSessionKey`, or `spawnedBy` as OpenClaw falls back to it. */
export function parentOf(row: Row): string | undefined {
  return str(row, 'parentSessionKey') ?? str(row, 'spawnedBy');
}

/** One row as OpenClaw's tool shows it, from a `sessions.list` row; only what the row says. */
export function toolRow(ctx: SidecarContext, row: Row): Record<string, unknown> {
  const kind = kindOf(ctx, row);
  const label = str(row, 'label');
  const displayName = str(row, 'displayName');
  const parent = parentOf(row);
  const status = runStatusOf(row);
  const thinking = str(row, 'thinkingLevel') ?? str(row, 'thinking');
  // The reporting tool includes historical sessions, including imported chats.
  const active = str(row, 'model');
  const recorded = active ? undefined : str(row, 'recordedModel');
  const historical = parseModelRef(recorded);
  const model = active ?? historical?.model ?? recorded;
  const provider = active ? str(row, 'modelProvider') : historical?.provider;
  return {
    key: row.key,
    ...(str(row, 'sessionId') ? { sessionId: str(row, 'sessionId') } : {}),
    agentId: str(row, 'agentId') ?? ctx.agentId,
    kind,
    channel: kind === 'cron' ? 'internal' : str(row, 'channel') ?? 'unknown',
    archived: row.archived === true,
    pinned: row.pinned === true,
    sidebarRoot: row.sidebarRoot === true,
    ...(label ? { label } : {}),
    ...(displayName ? { displayName } : {}),
    ...(parent ? { parentSessionKey: parent } : {}),
    ...(num(row, 'updatedAt') !== undefined ? { updatedAt: num(row, 'updatedAt') } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { modelProvider: provider } : {}),
    ...(thinking ? { thinkingLevel: thinking } : {}),
    ...(num(row, 'contextTokens') !== undefined ? { contextTokens: num(row, 'contextTokens') } : {}),
    ...(num(row, 'totalTokens') !== undefined ? { totalTokens: num(row, 'totalTokens') } : {}),
    ...(status ? { status } : {}),
    ...(typeof row.abortedLastRun === 'boolean' ? { abortedLastRun: row.abortedLastRun } : {}),
  };
}

function kindsArg(args: ToolArgs): Set<string> | null {
  const value = args.kinds;
  if (value === undefined || value === null) return null;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length > KINDS.length * 2 || !list.every((k) => typeof k === 'string')) {
    throw new ToolInputError(`kinds must be a list of ${KINDS.join(', ')}`);
  }
  const kinds = new Set(list.map((k) => (k as string).toLowerCase()));
  for (const kind of kinds) if (!(KINDS as readonly string[]).includes(kind)) throw new ToolInputError(`kinds must be a list of ${KINDS.join(', ')}`);
  return kinds.size > 0 ? kinds : null;
}

function matches(row: Row, search: string): boolean {
  const needle = search.toLowerCase();
  return ['key', 'label', 'displayName', 'sessionId'].some((name) => str(row, name)?.toLowerCase().includes(needle));
}

/** How many of the rows fit the byte budget with the rest of the result. */
function fitting(rows: readonly Record<string, unknown>[], result: (count: number) => Record<string, unknown>): number {
  let low = 0;
  let high = rows.length;
  const fits = (count: number) => Buffer.byteLength(JSON.stringify(result(count)), 'utf8') <= LIST_MAX_BYTES;
  if (fits(high)) return high;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

export const sessionsList: ToolHandler = async (args, ctx) => {
  refuseArgs('sessions_list', args, [
    'relationship', 'ownerId', 'creatorId', 'projectId', 'workspaceDir', 'group', 'pinned', 'hasBoard',
    'archived', 'messageLimit', 'includeDerivedTitles', 'includeLastMessage',
  ], (name, value) => (name === 'archived' || name === 'includeDerivedTitles' || name === 'includeLastMessage') ? value === false : name === 'messageLimit' && value === 0);
  const limit = Math.min(integerArg(args, 'limit', { min: 1, max: Number.MAX_SAFE_INTEGER }) ?? DEFAULT_LIMIT, MAX_LIMIT);
  const offset = integerArg(args, 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0;
  const activeMinutes = integerArg(args, 'activeMinutes', { min: 1, max: 10_000_000 });
  const agentId = stringArg(args, 'agentId', { maxLength: 64 });
  const label = stringArg(args, 'label', { maxLength: 512 });
  const search = stringArg(args, 'search', { maxLength: 512 });
  const kinds = kindsArg(args);
  const excludeSubagents = booleanArg(args, 'excludeSubagents') === true;
  const activeOnly = booleanArg(args, 'activeOnly') === true;

  const listed = agentId && agentId !== ctx.agentId
    ? []
    // Every row at once: the sidecar's list is bounded (about 200), and the tool pages it itself
    : await listRows(ctx, { limit: 1_000, ...(activeMinutes ? { activeMinutes } : {}) });
  const selected = listed.filter((row) => (
    (!label || str(row, 'label') === label)
    && (!search || matches(row, search))
    && (!kinds || kinds.has(kindOf(ctx, row)))
    && (!excludeSubagents || !parentOf(row))
    && (!activeOnly || ['queued', 'running'].includes(runStatusOf(row) ?? ''))
  ));
  const page = selected.slice(offset, offset + limit).map((row) => toolRow(ctx, row));
  const after = offset + page.length < selected.length;
  const result = (count: number): Record<string, unknown> => {
    const more = count < page.length || after;
    return {
      count,
      sessions: page.slice(0, count),
      hasMore: more,
      ...(more ? { nextOffset: offset + count } : {}),
      limitApplied: limit,
      ...(count < page.length ? { truncationReason: 'byte-limit' } : {}),
    };
  };
  const count = fitting(page, result);
  if (count === 0 && page.length > 0) {
    throw new ToolInputError('Session metadata exceeds the 64 KiB result budget; use a narrower inventory query');
  }
  return jsonResult(result(count));
};
