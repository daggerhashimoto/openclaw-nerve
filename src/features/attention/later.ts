/**
 * Later: the operator parks an item on the board until a time or until it changes, and it
 * leaves its lane for the folded Later group at the end of Waiting on you. Parked items do not
 * count as waiting and never light the facade. The list lives on the server
 * (`/api/attention/later`), so a Later set on the phone also holds on desktop.
 *
 * This module is the pure part: the four choices and the times they mean, the wake words
 * ("until 18:00", "until it changes"), whether an entry still holds its item, and the requests.
 */

import type { KanbanTask } from '@/features/kanban/types';
import { getSessionKey, type Session } from '@/types';
import { formatDayClock } from './briefCopy';
import { sessionActivity, WORKING_DAY_HOUR } from './today/buildDay';
import type { AttentionItem } from './types';

export type LaterWake = 'time' | 'change';

export interface LaterEntry {
  key: string;
  wake: LaterWake;
  /** A time entry: when it comes back, ms. */
  until?: number;
  /** A change entry: the item's newest activity when it was parked, ms. */
  stamp?: number;
  parkedAt: number;
}

export interface LaterRequest {
  key: string;
  wake: LaterWake;
  until?: number;
  stamp?: number;
}

export type LaterChoice = 'hour' | 'evening' | 'morning' | 'change';

export const LATER_CHOICES: ReadonlyArray<{ choice: LaterChoice; label: string }> = [
  { choice: 'hour', label: 'In 1 hour' },
  { choice: 'evening', label: 'This evening' },
  { choice: 'morning', label: 'Tomorrow morning' },
  { choice: 'change', label: 'When it changes' },
];

const HOUR_MS = 3_600_000;
const EVENING_HOUR = 18;
/** After this hour "This evening" is tomorrow's evening. */
const EVENING_CUTOFF_HOUR = 17;
const MORNING_HOUR = 9;

function at(now: number, hour: number, dayOffset = 0): number {
  const date = new Date(now);
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}

/**
 * When a choice brings the item back. "This evening" is 18:00 today, or tomorrow once it is past
 * 17:00; "Tomorrow morning" is 09:00 the next day, or this coming 09:00 while the night is still
 * the working day before (until 04:00). "When it changes" has no time.
 */
export function laterUntil(choice: LaterChoice, now: number): number | undefined {
  switch (choice) {
    case 'hour':
      return now + HOUR_MS;
    case 'evening':
      return now > at(now, EVENING_CUTOFF_HOUR) ? at(now, EVENING_HOUR, 1) : at(now, EVENING_HOUR);
    case 'morning':
      return new Date(now).getHours() < WORKING_DAY_HOUR ? at(now, MORNING_HOUR) : at(now, MORNING_HOUR, 1);
    case 'change':
      return undefined;
  }
}

const FAILURES = new Set<AttentionItem['kind']>(['task-failed', 'cron-failed', 'session-failed']);

/**
 * The key Later keeps an item under. A failure's board key names its run, so a job failing every
 * ten minutes is a new item each time; Later keeps the job itself, so "In 1 hour" holds across new
 * failing runs and only "When it changes" lets a new run bring it back (by its newer stamp).
 */
export function laterKeyOf(item: Pick<AttentionItem, 'key' | 'kind' | 'source' | 'sourceId'>): string {
  return FAILURES.has(item.kind) ? `${item.source}:${item.sourceId}:${item.kind}` : item.key;
}

/** The request for a choice. A change entry carries the item's newest activity now. */
export function laterRequest(key: string, choice: LaterChoice, now: number, stamp: number): LaterRequest {
  return choice === 'change'
    ? { key, wake: 'change', stamp }
    : { key, wake: 'time', until: laterUntil(choice, now) };
}

/** The Needs you items Dismiss is offered on: the ones with no other way to say "not now, not ever". */
const DISMISSABLE = new Set<AttentionItem['kind']>(['ask', 'review', 'proposal']);

/**
 * Dismiss: an agent's question, a review or a proposal leaves Needs you without an answer. Exec
 * approvals have Deny and `ask_user` questions have Skip (both tell the agent), and failures have
 * Mark seen.
 */
export function canDismiss(item: Pick<AttentionItem, 'kind'>): boolean {
  return DISMISSABLE.has(item.kind);
}

/** A dismissal's stamp: nothing the same item does is newer than it, and it marks the entry as one. */
export const DISMISS_STAMP = Number.MAX_SAFE_INTEGER;

type Dismissable = Pick<AttentionItem, 'key' | 'kind' | 'source' | 'sourceId'> & { detail?: Pick<AttentionItem['detail'], 'version' | 'reviewAt'> };

/**
 * The key a dismissal is kept under. A question's key names its message and a proposal's key the
 * proposal, so the next one is a new item already. A review keeps one key however often its task
 * comes back, so its dismissal names when this review came up: a note or a label leaves it
 * dismissed, and the next result, or the card coming back to review, is a new one.
 *
 * A card in review since before the server kept that time has none until its next edit. Its
 * dismissal names the task version it showed, as they all did, so one made before still holds. The
 * edit gives the card its time and brings it back that once.
 */
export function dismissKeyOf(item: Dismissable): string {
  if (item.kind !== 'review') return laterKeyOf(item);
  const { reviewAt, version } = item.detail ?? {};
  if (reviewAt !== undefined) return `${item.key}:at${reviewAt}`;
  return version !== undefined ? `${item.key}:v${version}` : laterKeyOf(item);
}

/**
 * The request for Dismiss: a change entry nothing wakes. The dismissed item stays out whatever
 * else its chat or task does, and only a new item (a new key) comes up.
 */
export function dismissRequest(item: Dismissable): LaterRequest {
  return { key: dismissKeyOf(item), wake: 'change', stamp: DISMISS_STAMP };
}

/** The entry is a dismissal, not a Later: it is not counted as later and reads "dismissed". */
export function isDismissal(entry: Pick<LaterEntry, 'wake' | 'stamp'>): boolean {
  return entry.wake === 'change' && entry.stamp === DISMISS_STAMP;
}

/** "until 18:00", "until Mon 09:00", "until it changes"; a dismissal says "dismissed". */
export function laterWords(entry: Pick<LaterEntry, 'wake' | 'until' | 'stamp'>, now: number): string {
  if (isDismissal(entry)) return 'dismissed';
  if (entry.wake === 'change' || entry.until === undefined) return 'until it changes';
  return `until ${formatDayClock(entry.until, now)}`;
}

/** The receipt: "Later until 18:00". */
export function laterReceipt(entry: Pick<LaterEntry, 'wake' | 'until'>, now: number): string {
  return `Later ${laterWords(entry, now)}`;
}

/**
 * The item's newest activity: its own event, its thread's last message, its task's last update.
 * A new failing run or a new question is a new item key, so it never stays parked.
 */
export function changeStamp(
  item: AttentionItem,
  sessions: ReadonlyMap<string, Session>,
  tasks: ReadonlyMap<string, KanbanTask>,
): number {
  const session = item.detail.sessionKey ? sessions.get(item.detail.sessionKey) : undefined;
  const task = item.source === 'tasks' ? tasks.get(item.sourceId) : undefined;
  return Math.max(
    item.updatedAt,
    (session && sessionActivity(session)) ?? 0,
    task?.updatedAt ?? 0,
  );
}

/** The entry still holds its item: its time has not come, or nothing newer has happened. */
export function isParked(entry: LaterEntry, stamp: number, now: number): boolean {
  if (entry.wake === 'time') return (entry.until ?? 0) > now;
  return stamp <= (entry.stamp ?? entry.parkedAt);
}

export function sessionsByKey(sessions: readonly Session[]): Map<string, Session> {
  const byKey = new Map<string, Session>();
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (key) byKey.set(key, session);
  }
  return byKey;
}

// ── Requests ─────────────────────────────────────────────────────────

export const LATER_URL = '/api/attention/later';

function parseEntry(value: unknown): LaterEntry | null {
  const raw = value as Partial<LaterEntry> | null;
  if (!raw || typeof raw.key !== 'string' || (raw.wake !== 'time' && raw.wake !== 'change') || typeof raw.parkedAt !== 'number') return null;
  return {
    key: raw.key,
    wake: raw.wake,
    parkedAt: raw.parkedAt,
    ...(typeof raw.until === 'number' ? { until: raw.until } : {}),
    ...(typeof raw.stamp === 'number' ? { stamp: raw.stamp } : {}),
  };
}

async function errorOf(res: Response): Promise<Error> {
  const data = await res.json().catch(() => null) as { error?: string } | null;
  return new Error(data?.error || `HTTP ${res.status}`);
}

export async function fetchLater(signal?: AbortSignal): Promise<LaterEntry[]> {
  const res = await fetch(LATER_URL, { signal });
  if (!res.ok) throw await errorOf(res);
  const data = await res.json() as { later?: unknown };
  if (!Array.isArray(data?.later)) throw new Error('Unexpected answer');
  return data.later.map(parseEntry).filter((entry): entry is LaterEntry => entry !== null);
}

export async function postLater(request: LaterRequest, keepalive = false): Promise<LaterEntry> {
  const res = await fetch(LATER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    ...(keepalive ? { keepalive: true } : {}),
  });
  if (!res.ok) throw await errorOf(res);
  const entry = parseEntry(((await res.json()) as { entry?: unknown }).entry);
  if (!entry) throw new Error('Unexpected answer');
  return entry;
}

export async function deleteLater(key: string): Promise<void> {
  const res = await fetch(`${LATER_URL}?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
  if (!res.ok) throw await errorOf(res);
}
