/**
 * Exec approval requests: an agent wants to run a command and the gateway holds it until the
 * operator decides. Read with `exec.approval.list`, kept current by the gateway's
 * `exec.approval.requested` and `exec.approval.resolved` events, and answered with
 * `exec.approval.resolve` `{ id, decision }`.
 *
 * The list answers `[{ id, request, createdAtMs, expiresAtMs, approvalKind }]`, where `request`
 * carries `command` (the full command), `commandPreview` (a shorter form), `cwd`, `host`, `agentId`, `sessionKey`, `warningText` and
 * `allowedDecisions` (a subset of allow-once, allow-always and deny). A gateway without the
 * methods answers "unknown method"; then the source is off and the board works without it.
 */

import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { isLostAnswer } from '@/lib/lostAnswer';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import type { GatewayEvent } from '@/types';
import type { SourceStatus } from './types';

export type ApprovalDecision = 'allow-once' | 'allow-always' | 'deny';

export interface ExecApproval {
  id: string;
  /** The full command, as the gateway's own prompt shows it. */
  command: string;
  /** The gateway's shorter preview, when it differs from the command. */
  preview?: string;
  cwd?: string;
  host?: string;
  agentId?: string;
  sessionKey?: string;
  warning?: string;
  decisions: ApprovalDecision[];
  createdAt: number;
  expiresAt?: number;
}

const DECISIONS: ApprovalDecision[] = ['allow-once', 'allow-always', 'deny'];
/** Re-read this often while the board is open, visible and online, in case an event was missed. */
export const APPROVALS_POLL_MS = 30_000;
const UNSUPPORTED = /unknown method|method not found|does not support|missing scope|not authorized|unauthorized|forbidden/i;
const OFF_STATUS: SourceStatus = { state: 'off' };

function sameApprovals(a: ExecApproval[], b: ExecApproval[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.command !== y.command ||
      x.preview !== y.preview ||
      x.cwd !== y.cwd ||
      x.host !== y.host ||
      x.agentId !== y.agentId ||
      x.sessionKey !== y.sessionKey ||
      x.warning !== y.warning ||
      x.createdAt !== y.createdAt ||
      x.expiresAt !== y.expiresAt ||
      x.decisions.length !== y.decisions.length ||
      x.decisions.some((d, j) => d !== y.decisions[j])
    ) {
      return false;
    }
  }
  return true;
}

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function canPoll(): boolean {
  return isPageVisible() && readOnlineStatus();
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** One entry from the list or a requested event; null when it carries no id or command. */
export function normalizeApproval(raw: unknown, now = Date.now()): ExecApproval | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const id = text(entry.id);
  const request = (entry.request && typeof entry.request === 'object' ? entry.request : {}) as Record<string, unknown>;
  // The gateway's own display rule: the command (or a node run plan's text) is the command, and
  // the preview is shown beside it only when it differs. The operator sees the full command.
  const plan = (request.systemRunPlan && typeof request.systemRunPlan === 'object' ? request.systemRunPlan : {}) as Record<string, unknown>;
  const command = text(request.command) ?? text(plan.commandText) ?? text(entry.commandText) ?? text(request.commandPreview) ?? text(entry.commandPreview);
  if (!id || !command) return null;
  const previewText = text(request.commandPreview) ?? text(plan.commandPreview) ?? text(entry.commandPreview);
  const preview = previewText && previewText !== command ? previewText : undefined;
  const allowed = Array.isArray(request.allowedDecisions) ? request.allowedDecisions : entry.allowedDecisions;
  const decisions = Array.isArray(allowed)
    ? DECISIONS.filter((decision) => allowed.includes(decision))
    : ['allow-once', 'deny'] as ApprovalDecision[];
  const createdAt = typeof entry.createdAtMs === 'number' ? entry.createdAtMs : now;
  return {
    id,
    command,
    preview,
    cwd: text(request.cwd),
    host: text(request.host),
    agentId: text(request.agentId) ?? text(entry.agentId),
    sessionKey: text(request.sessionKey),
    warning: text(request.warningText),
    decisions,
    createdAt,
    expiresAt: typeof entry.expiresAtMs === 'number' ? entry.expiresAtMs : undefined,
  };
}

/** The list answer, as a bare array or wrapped in `{ approvals }`. */
export function normalizeApprovalList(raw: unknown, now = Date.now()): ExecApproval[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { approvals?: unknown }).approvals)
      ? (raw as { approvals: unknown[] }).approvals
      : [];
  return list
    .filter((entry) => !(entry && typeof entry === 'object' && 'approvalKind' in entry && (entry as { approvalKind?: unknown }).approvalKind !== 'exec'))
    .map((entry) => normalizeApproval(entry, now))
    .filter((entry): entry is ExecApproval => entry !== null);
}

export function isUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return UNSUPPORTED.test(message);
}

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/**
 * How a request ended. `withdrawn`: denied because the operator asked for something else. `answered`: by
 * somebody, nobody said how. `gone`: the gateway does not list it any more, and nobody said why.
 */
export type ApprovalEnd = 'allowed' | 'denied' | 'withdrawn' | 'expired' | 'answered' | 'gone';

/** A request that is over, for the chat it stood in. */
export interface EndedApproval {
  approval: ExecApproval;
  end: ApprovalEnd;
  at: number;
  /** Answered on this page, here or on the Desk, and not in another window. */
  here: boolean;
}

/** What this page has answered, until the list no longer holds the request. */
const answering = new Map<string, ApprovalEnd>();
/** Those of them whose answer was lost with the line. It may arrive late, or never. */
const unsure = new Set<string>();

/**
 * Sends one decision. Only `id` and `decision` go out: the gateway's params are a closed object.
 * `as` says why, for the chat's own record.
 */
export async function resolveApproval(
  rpc: Rpc | undefined, id: string, decision: ApprovalDecision, as: ApprovalEnd = decision === 'deny' ? 'denied' : 'allowed',
): Promise<void> {
  if (typeof rpc !== 'function') throw new Error('Not connected');
  answering.set(id, as);
  unsure.delete(id);
  try {
    await rpc('exec.approval.resolve', { id, decision });
  } catch (error) {
    // The gateway may have taken it. What was pressed here is not to be told as somebody else's
    if (isLostAnswer(error)) unsure.add(id);
    else answering.delete(id);
    throw error;
  }
}

/** How a command ended, when its request is over. */
export function endedCommand(id: string): EndedApproval | undefined {
  return shared.ended.filter(({ approval }) => approval.id === id).at(-1);
}

export interface ExecApprovalsState {
  approvals: ExecApproval[];
  /** The latest requests that are over, oldest first. */
  ended: readonly EndedApproval[];
  status: SourceStatus;
  /** Reads the list again now. */
  reload: () => void;
  /** Drops one approval at once, after the operator answered it. */
  forget: (id: string) => void;
}

type Snapshot = Pick<ExecApprovalsState, 'approvals' | 'ended' | 'status'>;
type Subscribe = (handler: (event: GatewayEvent) => void) => () => void;

const START: Snapshot = { approvals: [], ended: [], status: { state: 'loading' } };
const MAX_ENDED = 50;

/** One list for the whole page, so that the chat and the Desk always say the same. */
let shared = START;
let call: Rpc | undefined;
/** Moves with every read that is asked for; an older one then has nothing to say any more. */
let generation = 0;
/** What events and answers changed while a read was in flight: newer than what it brings. */
let changedMeanwhile: Set<string> | null = null;
/** A view joined that has not had an answer of its own yet, so the next one is told even when it brings nothing new. */
let joined = false;
let expiry: ReturnType<typeof setTimeout> | undefined;
const watchers = new Set<(next: Snapshot) => void>();

const isOver = ({ expiresAt }: ExecApproval, now: number) => expiresAt !== undefined && expiresAt <= now;

function publish(next: Snapshot, calmly = false): void {
  shared = next;
  const tell = () => { for (const watcher of [...watchers]) watcher(next); };
  if (calmly) startTransition(tell);
  else tell();
  clearTimeout(expiry);
  const ends = next.approvals.flatMap(({ expiresAt }) => (expiresAt === undefined ? [] : [expiresAt]));
  if (ends.length > 0) expiry = setTimeout(dropExpired, Math.min(Math.max(0, Math.min(...ends) - Date.now()), 2_147_000_000));
}

function dropExpired(): void {
  const now = Date.now();
  const left = shared.approvals.filter((approval) => !isOver(approval, now));
  publish(left.length === shared.approvals.length ? shared : { ...shared, approvals: left, ended: endedWith(left, now) });
}

/** Whether what the gateway tells is what was pressed here. */
function agrees(pressed: ApprovalEnd | undefined, heard: ApprovalEnd): boolean {
  return heard === 'answered' || (pressed === 'withdrawn' ? 'denied' : pressed) === heard;
}

/** The record of ended requests, with those that `next` no longer holds. */
function endedWith(next: ExecApproval[], now: number, told?: { id: string; end: ApprovalEnd }): readonly EndedApproval[] {
  const gone = shared.approvals.filter(({ id }) => !next.some((approval) => approval.id === id));
  if (gone.length === 0) return shared.ended;
  const over = gone.map((approval): EndedApproval => {
    const heard = told?.id === approval.id ? told.end : undefined;
    const pressed = answering.get(approval.id);
    // An answer that may never have arrived is not what ended it when the gateway tells of another one
    const mine = unsure.has(approval.id) && heard && !agrees(pressed, heard) ? undefined : pressed;
    answering.delete(approval.id);
    unsure.delete(approval.id);
    const end = mine ?? heard ?? (isOver(approval, now) ? 'expired' : 'gone');
    return { approval, end, at: now, here: mine !== undefined };
  });
  return [...shared.ended, ...over].slice(-MAX_ENDED);
}

function remove(id: string, end: ApprovalEnd): void {
  changedMeanwhile?.add(id);
  const next = shared.approvals.filter((approval) => approval.id !== id);
  if (next.length !== shared.approvals.length) publish({ ...shared, approvals: next, ended: endedWith(next, Date.now(), { id, end }) });
}

function endOf(decision: unknown): ApprovalEnd {
  if (decision === 'deny') return 'denied';
  return decision === 'allow-once' || decision === 'allow-always' ? 'allowed' : 'answered';
}

function hear(event: GatewayEvent): void {
  if (event.event === 'exec.approval.requested') {
    const entry = normalizeApproval(event.payload);
    if (!entry) return;
    changedMeanwhile?.add(entry.id);
    publish({ ...shared, approvals: [...shared.approvals.filter(({ id }) => id !== entry.id), entry] });
  } else if (event.event === 'exec.approval.resolved') {
    const { id: raw, decision } = (event.payload ?? {}) as { id?: unknown; decision?: unknown };
    const id = text(raw);
    if (id) remove(id, endOf(decision));
    readAgain();
  }
}

async function read(force: boolean): Promise<void> {
  if (readers === 0 || !call || !canPoll() || (!force && changedMeanwhile)) return;
  const mine = ++generation;
  const changed = new Set<string>();
  changedMeanwhile = changed;
  try {
    const answer = await call('exec.approval.list', {});
    if (mine !== generation) return;
    const now = Date.now();
    const fetched = normalizeApprovalList(answer, now).filter((entry) => !isOver(entry, now) && !changed.has(entry.id));
    const newer = shared.approvals.filter((entry) => changed.has(entry.id) && !isOver(entry, now));
    const next = [...fetched, ...newer];
    // Still listed after the line came back: whoever pressed is told so. The answer can be on its way all the same
    const missed = next.some(({ id }) => unsure.has(id));
    const same = sameApprovals(shared.approvals, next);
    if (same && !force && !joined && !missed && shared.status.state === 'live') return;
    joined = false;
    publish(
      { approvals: same ? shared.approvals : next, ended: endedWith(next, now), status: { state: 'live', checkedAt: now } },
      shared.status.state === 'loading',
    );
  } catch (error) {
    if (mine !== generation) return;
    if (isUnsupportedError(error)) {
      if (shared.status.state !== 'off' || shared.approvals.length > 0) publish({ ...shared, approvals: [], status: OFF_STATUS });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (shared.status.state !== 'error' || shared.status.error !== message) publish({ ...shared, status: { state: 'error', error: message } });
  } finally {
    if (mine === generation) changedMeanwhile = null;
  }
}

const readAgain = () => { void read(true); };

/** The views that want the list kept current. The first one starts the clock, the last one stops it. */
let readers = 0;
let stopClock: (() => void) | null = null;

function keepCurrent(): () => void {
  readers += 1;
  if (readers === 1) stopClock = startClock();
  else {
    // A view may trust only what was read since it opened, such as the counts of the top bar
    joined = true;
    if (!changedMeanwhile) void read(true);
  }
  return () => {
    readers -= 1;
    if (readers > 0) return;
    stopClock?.();
    stopClock = null;
    generation += 1;
    changedMeanwhile = null;
  };
}

/** Reads now and every 30 seconds, and not at all while nobody can see it or the browser is offline. */
function startClock(): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const look = () => {
    if (!canPoll()) {
      if (timer !== null) clearInterval(timer);
      timer = null;
    } else if (timer === null) {
      void read(false);
      timer = setInterval(() => { void read(false); }, APPROVALS_POLL_MS);
    }
  };
  look();
  const unsubscribeOnline = subscribeToOnlineStatus(look);
  document.addEventListener('visibilitychange', look);
  return () => {
    if (timer !== null) clearInterval(timer);
    document.removeEventListener('visibilitychange', look);
    unsubscribeOnline();
  };
}

/** One pair of ears on each gateway, however many views show the list. */
const ears = new Map<Subscribe, { views: number; stop: () => void }>();

function listen(subscribe: Subscribe): () => void {
  const known = ears.get(subscribe) ?? { views: 0, stop: subscribe(hear) };
  known.views += 1;
  ears.set(subscribe, known);
  return () => {
    known.views -= 1;
    if (known.views > 0) return;
    known.stop();
    ears.delete(subscribe);
  };
}

function watch(watcher: (next: Snapshot) => void): () => void {
  watchers.add(watcher);
  watcher(shared);
  return () => {
    watchers.delete(watcher);
    // One view hands over to the next within the same turn. Without a next one, the list starts over.
    queueMicrotask(() => {
      if (watchers.size > 0) return;
      clearTimeout(expiry);
      answering.clear();
      unsure.clear();
      shared = START;
    });
  };
}

/**
 * The commands that wait for an OK, and those that were just answered. Every view reads the same
 * list: the first active one starts the reading, which pauses while the tab is hidden or the browser
 * is offline. Requests and answers land at once, on and off screen. `signal` changes (Refresh) read
 * the list again.
 */
export function useExecApprovals({ active, connected, signal }: { active: boolean; connected: boolean; signal?: unknown }): ExecApprovalsState {
  const gateway = useGateway() as Partial<ReturnType<typeof useGateway>>;
  const rpc = typeof gateway.rpc === 'function' ? gateway.rpc : undefined;
  const subscribe = typeof gateway.subscribe === 'function' ? gateway.subscribe : undefined;
  // A gateway that listed its methods without exec.approval.list has no approvals: the source is
  // off from the start and nothing is polled, as when the list is refused.
  const listAbsent = useGatewayLacks('exec.approval.list');
  const hasRpc = Boolean(rpc) && !listAbsent;
  const reading = active && connected && hasRpc;

  const [snapshot, setSnapshot] = useState(shared);
  useEffect(() => watch(setSnapshot), []);
  useEffect(() => { if (rpc) call = rpc; }, [rpc]);
  useEffect(() => (reading ? keepCurrent() : undefined), [reading]);
  useEffect(() => (subscribe && hasRpc ? listen(subscribe) : undefined), [subscribe, hasRpc]);

  const lastSignal = useRef(signal);
  useEffect(() => {
    if (signal === lastSignal.current) return;
    lastSignal.current = signal;
    if (reading) readAgain();
  }, [reading, signal]);

  const forget = useCallback((id: string) => remove(id, 'answered'), []);
  return { ...snapshot, status: hasRpc ? snapshot.status : OFF_STATUS, reload: readAgain, forget };
}
