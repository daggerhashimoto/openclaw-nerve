/**
 * `subagents` (`action: "list"`): the child sessions of the calling session that the sidecar
 * knows, with their runs, as OpenClaw 2026.12.2's tool lists them (`createSubagentsTool`):
 * `{status: 'ok', action: 'list', requesterSessionKey, callerSessionKey, callerIsSubagent, total,
 * active, recent, text}`.
 *
 * Hermes has no subagent tree the sidecar can read. The children are the sessions made through
 * the sidecar with the caller as their parent (`sessions.create` `parentSessionKey`, which
 * `sessions.list` reports as `spawnedBy`), read with `sessions.list({spawnedBy})`. A child is
 * listed only with a run the sidecar can see: its row's run status (`status`, or `hasActiveRun`),
 * the run id and start time from the sidecar's own send records. A child without either is not
 * reported, and a run that ended without an end time is not placed in the recent window: the tool
 * never claims a run it cannot see.
 *
 * `active` holds runs queued or going; `recent` the ones that ended in the last `recentMinutes`
 * (30 by default, 1440 at most, as OpenClaw). Nerve reads `active` and `recent` and matches its
 * run by `sessionKey`, then `runId`, then `label` (server/routes/kanban.ts pollSessionCompletion,
 * with `recentMinutes: 120`), and reads `status` (`done`, `killed`, `failed`, `timeout`,
 * `interrupted`) and `error`. OpenClaw's entries carry no `error`; the sidecar passes on the
 * failure its row reports, because Nerve shows it on the card.
 *
 * `wait` and `cancel` are not supported: answered 400.
 */
import type { SendRecord } from '../state/store.js';
import type { ToolHandler } from './invoke.js';
import { integerArg, jsonResult, listRows, modelRefOf, num, runStatusOf, str, stringArg, ToolInputError, type Row } from './results.js';
import { parentOf } from './sessionsList.js';

/** OpenClaw's default window and its MAX_RECENT_MINUTES. */
const DEFAULT_RECENT_MINUTES = 30;
const MAX_RECENT_MINUTES = 1_440;
/** Entries one answer lists at most (each list). */
const MAX_ENTRIES = 200;
const LABEL_MAX = 48;

const GOING: ReadonlySet<string> = new Set(['queued', 'running']);

export interface SubagentEntry {
  index: number;
  runId?: string;
  sessionKey: string;
  label: string;
  status: string;
  startedAt?: number;
  endedAt?: number;
  runtime?: string;
  runtimeMs?: number;
  model?: string;
  error?: string;
}

/** A duration as OpenClaw's compact form reads: `45s`, `3m12s`, `2h5m`. */
export function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ''}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ''}`;
}

/** The newest send of each of these sessions, from the sidecar's send records. */
export function newestSends(sends: Iterable<SendRecord>, keys: ReadonlySet<string>): Map<string, SendRecord> {
  const out = new Map<string, SendRecord>();
  for (const send of sends) {
    if (!keys.has(send.sessionKey)) continue;
    const held = out.get(send.sessionKey);
    if (!held || send.createdAt > held.createdAt) out.set(send.sessionKey, send);
  }
  return out;
}

/**
 * One child's entry, or null when the sidecar cannot see a run of it. The status is the row's
 * (the sessions group knows how the run ended, after a reset too); the send record adds the run id
 * and when it started, and the end time when the row has none.
 */
export function entryFor(row: Row, send: SendRecord | null, now: number): Omit<SubagentEntry, 'index'> | null {
  const status = runStatusOf(row);
  if (!status) return null;
  const going = GOING.has(status);
  // When the run started is known from its send only: the row's `startedAt` is the session's
  const startedAt = send?.createdAt;
  const endedAt = going ? undefined : num(row, 'endedAt') ?? send?.endedAt ?? undefined;
  const runtimeMs = startedAt !== undefined ? Math.max(0, (endedAt ?? now) - startedAt) : undefined;
  const label = (str(row, 'label') ?? str(row, 'displayName') ?? (row.key as string)).slice(0, LABEL_MAX);
  const error = going ? undefined : str(row, 'error') ?? str(row, 'lastRunError');
  const model = modelRefOf(row) ?? (going ? undefined : str(row, 'recordedModel'));
  return {
    ...(send ? { runId: send.key } : {}),
    sessionKey: row.key as string,
    label,
    status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(runtimeMs !== undefined ? { runtime: compactDuration(runtimeMs), runtimeMs } : {}),
    ...(model ? { model } : {}),
    ...(error && status !== 'done' && status !== 'killed' ? { error: error.slice(0, 500) } : {}),
  };
}

function line(entry: SubagentEntry): string {
  const facts = [entry.model, entry.runtime].filter(Boolean).join(', ');
  return `${entry.index}. ${entry.label}${facts ? ` (${facts})` : ''} ${entry.status}`;
}

export const subagents: ToolHandler = async (args, ctx, call) => {
  const action = stringArg(args, 'action', { maxLength: 32 }) ?? 'list';
  if (action !== 'list') throw new ToolInputError(`subagents: the Hermes sidecar supports action "list" only`);
  const recentMinutes = Math.min(integerArg(args, 'recentMinutes', { min: 1, max: Number.MAX_SAFE_INTEGER }) ?? DEFAULT_RECENT_MINUTES, MAX_RECENT_MINUTES);
  const requester = call.sessionKey;
  const now = Date.now();
  const since = now - recentMinutes * 60_000;

  const children = (await listRows(ctx, { spawnedBy: requester, limit: 1_000 })).filter((row) => parentOf(row) === requester);
  const sends = newestSends(ctx.state.allSends(), new Set(children.map((row) => row.key as string)));
  const active: Array<Omit<SubagentEntry, 'index'>> = [];
  const recent: Array<Omit<SubagentEntry, 'index'>> = [];
  let total = 0;
  for (const row of children) {
    const entry = entryFor(row, sends.get(row.key as string) ?? null, now);
    if (!entry) continue;
    total += 1;
    if (GOING.has(entry.status)) active.push(entry);
    else if (entry.endedAt !== undefined && entry.endedAt >= since) recent.push(entry);
  }
  // Newest first, as OpenClaw sorts its runs
  const newest = (a: Omit<SubagentEntry, 'index'>, b: Omit<SubagentEntry, 'index'>) => (b.startedAt ?? 0) - (a.startedAt ?? 0);
  let index = 0;
  const numbered = (list: Array<Omit<SubagentEntry, 'index'>>): SubagentEntry[] => list.sort(newest).slice(0, MAX_ENTRIES).map((entry) => ({ index: ++index, ...entry }));
  const activeEntries = numbered(active);
  const recentEntries = numbered(recent);
  const text = [
    'active subagents:',
    ...(activeEntries.length ? activeEntries.map(line) : ['(none)']),
    '',
    `recent (last ${recentMinutes}m):`,
    ...(recentEntries.length ? recentEntries.map(line) : ['(none)']),
  ].join('\n');
  return jsonResult({
    status: 'ok',
    action: 'list',
    requesterSessionKey: requester,
    callerSessionKey: requester,
    callerIsSubagent: false,
    total,
    active: activeEntries,
    recent: recentEntries,
    text,
  });
};
