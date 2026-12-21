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

import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useGatewayLacks } from '@/lib/gatewayMethods';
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

/** Sends one decision. Only `id` and `decision` go out: the gateway's params are a closed object. */
export async function resolveApproval(rpc: Rpc | undefined, id: string, decision: ApprovalDecision): Promise<void> {
  if (typeof rpc !== 'function') throw new Error('Not connected');
  await rpc('exec.approval.resolve', { id, decision });
}

export interface ExecApprovalsState {
  approvals: ExecApproval[];
  status: SourceStatus;
  /** Reads the list again now. */
  reload: () => void;
  /** Drops one approval at once, after the operator answered it. */
  forget: (id: string) => void;
}

/**
 * Pending exec approvals while the board is open and the socket is up. Expired entries are
 * dropped on every read. `signal` changes (Refresh) read the list again. Polling pauses while
 * the tab is hidden or the browser is offline.
 */
export function useExecApprovals({ active, connected, signal }: { active: boolean; connected: boolean; signal?: unknown }): ExecApprovalsState {
  const gateway = useGateway() as Partial<ReturnType<typeof useGateway>>;
  const rpc = typeof gateway.rpc === 'function' ? gateway.rpc : undefined;
  const subscribe = typeof gateway.subscribe === 'function' ? gateway.subscribe : undefined;
  const [approvals, setApprovals] = useState<ExecApproval[]>([]);
  const approvalsRef = useRef<ExecApproval[]>(approvals);
  const [status, setStatus] = useState<SourceStatus>(() => (rpc ? { state: 'loading' } : OFF_STATUS));
  const statusRef = useRef(status);
  useLayoutEffect(() => {
    approvalsRef.current = approvals;
    statusRef.current = status;
  });
  const [reloads, setReloads] = useState(0);
  const rpcRef = useRef(rpc);
  useEffect(() => { rpcRef.current = rpc; }, [rpc]);
  const readRef = useRef<((force?: boolean) => void) | null>(null);
  const inFlightChangesRef = useRef<Set<string> | null>(null);
  const prevReloadsRef = useRef(reloads);
  const prevSignalRef = useRef(signal);

  const reload = useCallback(() => setReloads((n) => n + 1), []);
  const forget = useCallback((id: string) => {
    inFlightChangesRef.current?.add(id);
    setApprovals((prev) => {
      const next = prev.filter((approval) => approval.id !== id);
      if (next.length === prev.length) return prev;
      approvalsRef.current = next;
      return next;
    });
  }, []);

  // A gateway that listed its methods without exec.approval.list has no approvals: the source is
  // off from the start and nothing is polled, as when the list is refused.
  const listAbsent = useGatewayLacks('exec.approval.list');
  const hasRpc = Boolean(rpc) && !listAbsent;
  useEffect(() => {
    if (!active || !connected || !hasRpc) {
      readRef.current = null;
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let requestGen = 0;
    let id: ReturnType<typeof setInterval> | null = null;
    let paused = false;

    const read = async (force = false) => {
      const call = rpcRef.current;
      if (cancelled || !call || !canPoll()) return;
      if (!force && inFlight) return;
      const gen = ++requestGen;
      const changed = new Set<string>();
      inFlightChangesRef.current = changed;
      inFlight = true;
      try {
        const answer = await call('exec.approval.list', {});
        if (cancelled || gen !== requestGen) return;
        const now = Date.now();
        const fetched = normalizeApprovalList(answer, now).filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now);
        // Preserve per-ID event/mutation changes that arrived while this read was in flight.
        const currentById = new Map(approvalsRef.current.map((entry) => [entry.id, entry] as const));
        const next: ExecApproval[] = [];
        const seenIds = new Set<string>();
        for (const entry of fetched) {
          if (changed.has(entry.id)) {
            const current = currentById.get(entry.id);
            if (current && (current.expiresAt === undefined || current.expiresAt > now)) {
              next.push(current);
              seenIds.add(current.id);
            }
          } else {
            next.push(entry);
            seenIds.add(entry.id);
          }
        }
        for (const changedId of changed) {
          if (seenIds.has(changedId)) continue;
          const current = currentById.get(changedId);
          if (current && (current.expiresAt === undefined || current.expiresAt > now)) {
            next.push(current);
            seenIds.add(current.id);
          }
        }
        const isInitial = statusRef.current.state === 'loading';
        const dataChanged = !sameApprovals(approvalsRef.current, next);
        const stamp = statusRef.current.state !== 'live' || dataChanged || force;
        if (dataChanged || stamp) {
          if (dataChanged) approvalsRef.current = next;
          const nextStatus: SourceStatus | null = stamp ? { state: 'live', checkedAt: now } : null;
          if (nextStatus) statusRef.current = nextStatus;
          const commit = () => {
            if (dataChanged) setApprovals(next);
            if (nextStatus) setStatus(nextStatus);
          };
          if (isInitial) {
            startTransition(commit);
          } else {
            commit();
          }
        }
      } catch (error) {
        if (cancelled || gen !== requestGen) return;
        if (isUnsupportedError(error)) {
          if (approvalsRef.current.length > 0) {
            approvalsRef.current = [];
            setApprovals([]);
          }
          if (statusRef.current.state !== 'off') {
            statusRef.current = OFF_STATUS;
            setStatus(OFF_STATUS);
          }
        } else {
          const message = error instanceof Error ? error.message : String(error);
          if (statusRef.current.state !== 'error' || statusRef.current.error !== message) {
            const nextStatus: SourceStatus = { state: 'error', error: message };
            statusRef.current = nextStatus;
            setStatus(nextStatus);
          }
        }
      } finally {
        if (gen === requestGen) {
          inFlight = false;
          if (inFlightChangesRef.current === changed) inFlightChangesRef.current = null;
        }
      }
    };

    readRef.current = (force = false) => { void read(force); };

    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
      paused = true;
    };

    const start = () => {
      if (id !== null) return;
      paused = false;
      void read(false);
      id = setInterval(() => { void read(false); }, APPROVALS_POLL_MS);
    };

    if (canPoll()) start();
    else paused = true;

    const onVisibility = () => {
      if (!isPageVisible()) {
        stop();
      } else if (paused && canPoll()) {
        start();
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stop();
      } else if (paused && canPoll()) {
        start();
      }
    });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      readRef.current = null;
      inFlightChangesRef.current = null;
      if (id !== null) clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeOnline();
    };
  }, [active, connected, hasRpc]);

  useEffect(() => {
    const reloadsChanged = reloads !== prevReloadsRef.current;
    const signalChanged = signal !== prevSignalRef.current;
    prevReloadsRef.current = reloads;
    prevSignalRef.current = signal;
    if (!active || !connected || !hasRpc || (!reloadsChanged && !signalChanged)) return;
    readRef.current?.(true);
  }, [active, connected, hasRpc, reloads, signal]);

  // A request lands at once; a resolve (from here, a channel or another client) reads the list again.
  // Off screen too: a Desk that comes back with an old list would hold the approval behind "1 new".
  useEffect(() => {
    if (!subscribe || !hasRpc) return;
    return subscribe((event: GatewayEvent) => {
      if (event.event === 'exec.approval.requested') {
        const entry = normalizeApproval(event.payload);
        if (!entry) return;
        inFlightChangesRef.current?.add(entry.id);
        setApprovals((prev) => {
          const next = [...prev.filter((approval) => approval.id !== entry.id), entry];
          approvalsRef.current = next;
          return next;
        });
      } else if (event.event === 'exec.approval.resolved') {
        const id = text((event.payload as { id?: unknown } | undefined)?.id);
        if (id) {
          inFlightChangesRef.current?.add(id);
          setApprovals((prev) => {
            const next = prev.filter((approval) => approval.id !== id);
            if (next.length === prev.length) return prev;
            approvalsRef.current = next;
            return next;
          });
        }
        setReloads((n) => n + 1);
      }
    });
  }, [subscribe, hasRpc]);

  return { approvals, status: hasRpc ? status : OFF_STATUS, reload, forget };
}
