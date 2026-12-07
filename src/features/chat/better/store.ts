/**
 * The Better runs of this page, one per chat, kept outside React so a composer
 * remount or a chat switch cannot lose a run.
 *
 * The Gateway owns the helper; this store only holds the take receipt, the progress
 * the Gateway reports and the result once this browser takes it. Polling is paused
 * while the socket is down and slower while the tab is hidden. A run that finishes
 * while its chat is not open is kept as "Use this": the composer is never written
 * from another chat, and a result this page did not watch finish is never inserted
 * by itself.
 */
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import {
  BETTER_METHOD,
  type BetterActive,
  type BetterProgress,
  type BetterReceipt,
  type BetterResult,
  type BetterStarted,
} from './contract';

export type BetterPhase = 'starting' | 'running' | 'cancelling' | 'done' | 'error' | 'cancelled';

export interface BetterRun {
  sessionKey: string;
  phase: BetterPhase;
  /** The draft the run was started on: what Undo restores after an automatic rewrite. */
  original: string;
  runId?: string;
  token?: string;
  startedAt?: number;
  progress?: BetterProgress;
  improved?: string;
  readOnly?: boolean;
  error?: string;
  /** When this page put the rewrite in the composer, and the draft it replaced. */
  appliedAt?: number;
  undoText?: string;
  /** The draft changed while Better worked, so the rewrite waits behind "Use this". */
  needsApply?: boolean;
  /** Cancel was pressed before the start receipt arrived; send it once the receipt does. */
  cancelRequested?: boolean;
  /** Restored from localStorage rather than watched from its start in this page. */
  recovered?: boolean;
  /** This page saw the run still working, so its finish is one this page watched. */
  sawRunning?: boolean;
}

interface StoredBetterRun {
  runId: string;
  token: string;
  original: string;
  improved?: string;
  readOnly?: boolean;
  appliedAt?: number;
  undoText?: string;
  startedAt?: number;
}

interface BetterTransport {
  rpc: (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;
  connected: boolean;
  visible: boolean;
}

interface BetterDraftIo {
  getDraft: () => string;
  setDraft: (text: string) => void;
  getComposer: () => HTMLTextAreaElement | null;
}

const STORAGE_PREFIX = 'nerve:better:';
const VISIBLE_POLL_MS = 1000;
const HIDDEN_POLL_MS = 5000;

const runs = new Map<string, BetterRun>();
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const recovered = new Set<string>();

let transport: BetterTransport | null = null;
let draftIo: BetterDraftIo | null = null;
let openSessionKey = '';
let version = 0;
let pollDelayOverride: number | null = null;

/** How long the next `active` poll waits: about a second in the open tab, slower when hidden. */
export function betterPollDelay(visible: boolean): number {
  return pollDelayOverride ?? (visible ? VISIBLE_POLL_MS : HIDDEN_POLL_MS);
}

export function subscribeBetter(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getBetterVersion(): number {
  return version;
}

export function getBetterRun(sessionKey: string): BetterRun | null {
  return runs.get(sessionKey) ?? null;
}

function changed() {
  version += 1;
  for (const listener of listeners) {
    try { listener(); } catch { /* a broken subscriber must not stop the others */ }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A socket drop or a timeout says nothing about the run: the next poll asks again. */
function isTransient(error: unknown): boolean {
  return /WebSocket disconnected|Not connected|Timeout/i.test(messageOf(error));
}

function stopPolling(sessionKey: string) {
  const timer = timers.get(sessionKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(sessionKey);
  }
}

function stopAllPolling() {
  for (const key of [...timers.keys()]) stopPolling(key);
}

function receiptOf(run: BetterRun): BetterReceipt | null {
  return run.runId && run.token ? { runId: run.runId, token: run.token } : null;
}

// ------------------------------------------------------------------ storage

function storageKey(sessionKey: string) {
  return `${STORAGE_PREFIX}${sessionKey}`;
}

function readReceipt(sessionKey: string): StoredBetterRun | null {
  try {
    const raw = localStorage.getItem(storageKey(sessionKey));
    if (!raw) return null;
    const held = JSON.parse(raw) as Partial<StoredBetterRun> | null;
    if (!held || typeof held.runId !== 'string' || typeof held.token !== 'string') return null;
    return { ...held, runId: held.runId, token: held.token, original: typeof held.original === 'string' ? held.original : '' };
  } catch {
    return null;
  }
}

function writeReceipt(run: BetterRun) {
  if (!run.runId || !run.token) return;
  const held: StoredBetterRun = {
    runId: run.runId,
    token: run.token,
    original: run.original,
    ...(run.improved !== undefined ? { improved: run.improved } : {}),
    ...(run.readOnly ? { readOnly: true } : {}),
    ...(run.appliedAt !== undefined ? { appliedAt: run.appliedAt } : {}),
    ...(run.undoText !== undefined ? { undoText: run.undoText } : {}),
    ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
  };
  try { localStorage.setItem(storageKey(run.sessionKey), JSON.stringify(held)); } catch { /* private mode, quota */ }
}

function clearReceipt(sessionKey: string) {
  try { localStorage.removeItem(storageKey(sessionKey)); } catch { /* ignore */ }
}

// ------------------------------------------------------------------ wiring

/** The mounted composer: where a rewrite is read from and written to. */
export function registerBetterDraft(io: BetterDraftIo): () => void {
  draftIo = io;
  return () => { if (draftIo === io) draftIo = null; };
}

/** The chat the operator is looking at; a run there may write its result when it finishes. */
export function setBetterOpenSession(sessionKey: string): () => void {
  openSessionKey = sessionKey;
  return () => { if (openSessionKey === sessionKey) openSessionKey = ''; };
}

export function setBetterTransport(next: BetterTransport | null): void {
  transport = next;
  stopAllPolling();
  if (!next?.connected) return;
  for (const run of runs.values()) {
    if (isBusy(run) && receiptOf(run)) schedulePoll(run.sessionKey);
  }
}

// ------------------------------------------------------------------ polling

function isBusy(run: BetterRun): boolean {
  return run.phase === 'starting' || run.phase === 'running' || run.phase === 'cancelling';
}

function schedulePoll(sessionKey: string) {
  if (timers.has(sessionKey)) return;
  const run = runs.get(sessionKey);
  if (!run || !isBusy(run) || !receiptOf(run)) return;
  // Disconnected polls are paused: the transport coming back arms them again.
  if (!transport?.connected) return;
  const delay = betterPollDelay(transport.visible);
  timers.set(sessionKey, setTimeout(() => {
    timers.delete(sessionKey);
    void pollOnce(sessionKey);
  }, delay));
}

function requestParams(run: BetterRun, op: 'active' | 'cancel' | 'take', input: unknown): Record<string, unknown> {
  const agentId = getSessionAgentId(run.sessionKey);
  return {
    sessionKey: run.sessionKey,
    ...(agentId ? { agentId } : {}),
    op,
    input,
  };
}

async function pollOnce(sessionKey: string) {
  const run = runs.get(sessionKey);
  const receipt = run ? receiptOf(run) : null;
  if (!run || !receipt || !isBusy(run) || !transport?.connected) return;
  try {
    const active = await transport.rpc(BETTER_METHOD, requestParams(run, 'active', receipt)) as BetterActive;
    if (runs.get(sessionKey) !== run) return;
    // Cancel or Dismiss may have won while this poll was in flight.
    if (!isBusy(run)) return;
    if (!active || !active.runId) {
      run.phase = 'error';
      run.error = 'This Better run is unavailable; run Better again.';
      clearReceipt(sessionKey);
      changed();
      return;
    }
    if (typeof active.startedAt === 'number') run.startedAt = active.startedAt;
    if (active.progress) {
      run.progress = active.progress;
      if (!active.progress.done) run.sawRunning = true;
    } else {
      run.sawRunning = true;
    }
    changed();
    if (active.progress?.done) {
      await takeResult(sessionKey);
      return;
    }
    schedulePoll(sessionKey);
  } catch (error) {
    if (runs.get(sessionKey) !== run) return;
    if (isTransient(error)) {
      schedulePoll(sessionKey);
      return;
    }
    run.phase = 'error';
    run.error = messageOf(error);
    changed();
  }
}

async function takeResult(sessionKey: string) {
  const run = runs.get(sessionKey);
  const receipt = run ? receiptOf(run) : null;
  if (!run || !receipt || !isBusy(run) || !transport?.connected) return;
  try {
    const result = await transport.rpc(BETTER_METHOD, requestParams(run, 'take', receipt)) as BetterResult;
    if (runs.get(sessionKey) !== run) return;
    if (!isBusy(run)) return;
    if (result.improved) {
      run.improved = result.improved;
      run.readOnly = result.readOnly === true;
      run.phase = 'done';
      // Take is one-shot: the rewrite must be on disk before anything else can fail.
      writeReceipt(run);
      const watched = !run.recovered || run.sawRunning === true;
      if (watched && openSessionKey === sessionKey && draftIo && draftIo.getDraft() === run.original) {
        applyBetter(sessionKey);
      } else {
        run.needsApply = true;
        changed();
      }
      return;
    }
    if (result.cancelled) {
      run.phase = 'cancelled';
      clearReceipt(sessionKey);
      changed();
      return;
    }
    run.phase = 'error';
    run.error = result.error || 'The helper failed without an error message.';
    changed();
  } catch (error) {
    if (runs.get(sessionKey) !== run) return;
    if (/still running/i.test(messageOf(error))) {
      schedulePoll(sessionKey);
      return;
    }
    run.phase = 'error';
    run.error = messageOf(error);
    changed();
  }
}

// ------------------------------------------------------------------ actions

export function startBetter(sessionKey: string, draft: string): void {
  if (!sessionKey || !draft.trim()) return;
  const existing = runs.get(sessionKey);
  if (existing && isBusy(existing)) return;
  if (draft.trim().startsWith('/')) {
    runs.set(sessionKey, {
      sessionKey,
      phase: 'error',
      original: draft,
      error: 'Better leaves slash commands alone. Write the request without the leading slash.',
    });
    changed();
    return;
  }
  if (!transport?.connected) {
    runs.set(sessionKey, {
      sessionKey,
      phase: 'error',
      original: draft,
      error: 'Better needs the Gateway connection. Reconnect, then try again.',
    });
    changed();
    return;
  }
  const run: BetterRun = { sessionKey, phase: 'starting', original: draft, startedAt: Date.now() };
  // A new press supersedes whatever the last run left here.
  clearReceipt(sessionKey);
  runs.set(sessionKey, run);
  changed();
  const agentId = getSessionAgentId(sessionKey);
  transport.rpc(BETTER_METHOD, {
    sessionKey,
    ...(agentId ? { agentId } : {}),
    op: 'start',
    input: { prompt: draft, send: false },
  }).then((value) => {
    if (runs.get(sessionKey) !== run) return;
    const started = value as BetterStarted;
    run.runId = started.runId;
    run.token = started.token;
    if (typeof started.startedAt === 'number') run.startedAt = started.startedAt;
    run.phase = run.cancelRequested ? 'cancelling' : 'running';
    writeReceipt(run);
    changed();
    if (run.cancelRequested) void cancelBetter(sessionKey);
    else schedulePoll(sessionKey);
  }, (error: unknown) => {
    if (runs.get(sessionKey) !== run) return;
    run.phase = 'error';
    run.error = messageOf(error) || 'Better could not start.';
    changed();
  });
}

export function cancelBetter(sessionKey: string): void {
  const run = runs.get(sessionKey);
  if (!run) return;
  if (run.phase === 'done' || run.phase === 'error' || run.phase === 'cancelled') return;
  const receipt = receiptOf(run);
  if (!receipt) {
    run.cancelRequested = true;
    run.phase = 'cancelling';
    changed();
    return;
  }
  run.phase = 'cancelling';
  changed();
  if (!transport?.connected) {
    run.phase = 'error';
    run.error = 'Better needs the Gateway connection to cancel. Reconnect, then dismiss this card.';
    changed();
    return;
  }
  transport.rpc(BETTER_METHOD, requestParams(run, 'cancel', receipt)).then((value) => {
    if (runs.get(sessionKey) !== run) return;
    const cancelled = Boolean((value as { cancelled?: unknown } | null)?.cancelled);
    if (cancelled) {
      run.phase = 'cancelled';
      clearReceipt(sessionKey);
      changed();
      return;
    }
    // The helper had already finished: collect what it made.
    run.phase = 'running';
    run.cancelRequested = false;
    changed();
    schedulePoll(sessionKey);
  }, (error: unknown) => {
    if (runs.get(sessionKey) !== run) return;
    run.phase = 'error';
    run.error = messageOf(error);
    changed();
  });
}

/** Put the rewrite in the composer, remembering the draft it replaces for Undo. */
export function applyBetter(sessionKey: string): void {
  const run = runs.get(sessionKey);
  if (!run?.improved) return;
  if (!draftIo) {
    run.needsApply = true;
    changed();
    return;
  }
  const before = draftIo.getDraft();
  draftIo.setDraft(run.improved);
  run.undoText = before;
  run.appliedAt = Date.now();
  run.needsApply = false;
  writeReceipt(run);
  changed();
}

export function undoBetter(sessionKey: string): void {
  const run = runs.get(sessionKey);
  if (!run?.appliedAt) return;
  draftIo?.setDraft(run.undoText ?? run.original);
  run.appliedAt = undefined;
  run.needsApply = false;
  clearReceipt(sessionKey);
  changed();
}

export function dismissBetter(sessionKey: string): void {
  stopPolling(sessionKey);
  recovered.delete(sessionKey);
  runs.delete(sessionKey);
  clearReceipt(sessionKey);
  changed();
}

// ------------------------------------------------------------------ recovery

/**
 * Pick up a run this page did not start, from the receipt it left in localStorage.
 * A stored rewrite is shown as it was taken, without asking for it again; a run
 * still in flight reattaches and keeps polling.
 */
export function recoverBetter(sessionKey: string): void {
  if (!sessionKey) return;
  const existing = runs.get(sessionKey);
  if (existing) {
    if (isBusy(existing)) schedulePoll(sessionKey);
    return;
  }
  if (recovered.has(sessionKey)) return;
  recovered.add(sessionKey);
  const held = readReceipt(sessionKey);
  if (!held) return;
  if (held.improved !== undefined && held.improved !== '') {
    const appliedAt = typeof held.appliedAt === 'number' ? held.appliedAt : undefined;
    runs.set(sessionKey, {
      sessionKey,
      phase: 'done',
      original: held.original,
      runId: held.runId,
      token: held.token,
      startedAt: held.startedAt,
      improved: held.improved,
      readOnly: held.readOnly === true,
      appliedAt,
      undoText: held.undoText ?? held.original,
      needsApply: appliedAt === undefined,
      recovered: true,
    });
    changed();
    return;
  }
  runs.set(sessionKey, {
    sessionKey,
    phase: 'running',
    original: held.original,
    runId: held.runId,
    token: held.token,
    startedAt: held.startedAt,
    recovered: true,
  });
  changed();
  schedulePoll(sessionKey);
}

/** Tests only: drop every run, receipt, timer and subscription. */
export function resetBetterStateForTests(): void {
  stopAllPolling();
  runs.clear();
  listeners.clear();
  recovered.clear();
  transport = null;
  draftIo = null;
  openSessionKey = '';
  version = 0;
  pollDelayOverride = null;
}

/** Tests only: ask again quickly instead of waiting out the production poll interval. */
export function setBetterPollDelayForTests(ms: number | null): void {
  pollDelayOverride = ms;
  if (!transport?.connected) return;
  stopAllPolling();
  for (const run of runs.values()) {
    if (isBusy(run) && receiptOf(run)) schedulePoll(run.sessionKey);
  }
}
