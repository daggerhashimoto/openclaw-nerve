import { isFailedCronStatus, isOkCronStatus } from './cronStatus';

export interface CronReceipt {
  jobId?: string;
  runId?: string;
  runAtMs?: number;
  ts?: number;
  status: string;
  completionStatus?: string;
  deliveryStatus?: string;
  delivered?: boolean;
  deliveryError?: string;
  deliverySuppressionReason?: string;
  triggerFired?: boolean;
  result?: { outcome: string; summary?: string };
  error?: string;
  summary?: string;
  durationMs?: number;
  sessionKey?: string;
  manual?: boolean;
  action?: string;
}

export interface CronRunEntry extends CronReceipt {
  at: number;
  /** Alias used by the board for a stable failure key. */
  runAt?: number;
}

export interface ReceiptPage {
  entries: CronRunEntry[];
  partial: boolean;
  hasMore: boolean;
  /** The gateway stopped answering before the window was read: asking again can complete it. */
  interrupted?: boolean;
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const bool = (value: unknown) => typeof value === 'boolean' ? value : undefined;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const outcomes = new Set(['no_change', 'progress', 'done', 'blocked', 'needs_attention']);

export function toMs(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  return typeof ms === 'number' && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

export function normalizeCronRun(raw: Record<string, unknown>): CronRunEntry | null {
  const ts = toMs(raw.ts);
  const runAtMs = toMs(raw.runAtMs);
  const at = ts ?? runAtMs ?? toMs(raw.timestamp);
  if (at === undefined) return null;
  const reported = record(raw.result) ? raw.result : undefined;
  const outcome = text(reported?.outcome);
  const duration = raw.durationMs ?? raw.duration;
  return {
    at, ts, runAtMs, runAt: runAtMs,
    jobId: text(raw.jobId), runId: text(raw.runId),
    status: text(raw.status) ?? 'unknown',
    completionStatus: text(raw.completionStatus),
    deliveryStatus: text(raw.deliveryStatus),
    delivered: bool(raw.delivered),
    deliveryError: text(raw.deliveryError),
    deliverySuppressionReason: text(raw.deliverySuppressionReason),
    triggerFired: bool(raw.triggerFired),
    result: outcome && outcomes.has(outcome) ? { outcome, summary: text(reported?.summary) } : undefined,
    error: text(raw.error), summary: text(raw.summary),
    durationMs: typeof duration === 'number' && Number.isFinite(duration) ? duration : undefined,
    sessionKey: text(raw.sessionKey),
    manual: bool(raw.manual), action: text(raw.action),
  };
}

export function parseReceiptPage(value: unknown, jobId: string): ReceiptPage {
  const outer = record(value) ? value : {};
  const page = record(outer.details) ? outer.details : outer;
  const raw = [value, outer.entries, outer.runs, page.entries, page.runs].find(Array.isArray);
  if (!raw) throw new Error('Unexpected response');
  // Old Nerve servers reported hasMore:false even after cutting the history.
  let partial = page.partial !== false || page.truncated === true;
  const entries: CronRunEntry[] = [];
  for (const item of raw) {
    const entry = record(item) && normalizeCronRun(item);
    if (!entry || (entry.jobId && entry.jobId !== jobId)) partial = true;
    else entries.push(entry);
  }
  return { entries, partial, hasMore: page.hasMore === true, ...(page.interrupted === true ? { interrupted: true } : {}) };
}

export function executionOf(run: CronReceipt) {
  if (run.manual) return run.action === 'spawned' ? 'Started' : 'Unknown';
  if (isOkCronStatus(run.status)) return 'Completed';
  if (isFailedCronStatus(run.status)) return 'Failed';
  return run.status.toLowerCase() === 'skipped' ? 'Skipped' : 'Unknown';
}

export function deliveryOf(run: CronReceipt) {
  switch (run.deliveryStatus) {
    case 'not-requested': return 'Not requested';
    case 'delivered': return 'Delivered';
    case 'not-delivered': return 'Not delivered';
    case 'error':
    case 'failed': return 'Failed';
    case undefined: return run.delivered === true ? 'Delivered' : run.delivered === false ? 'Not delivered' : 'Unknown';
    default: return 'Unknown';
  }
}
