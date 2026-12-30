import type { KanbanTask } from './kanban-store.js';
import type { GatewayRpcTransportError } from './gateway-rpc.js';

export const MAX_LAUNCH_RETRIES = 2;
export const LAUNCH_RETRY_BASE_MS = 60_000;
export const LAUNCH_RETRY_ACTOR = 'nerve:auto-dispatch';

/** The create transport failed and the task message was never submitted. */
export class KanbanPreSendCreateError extends Error {
  constructor(childSessionKey: string, cause: GatewayRpcTransportError) {
    super(`Could not confirm sessions.create for ${childSessionKey}. No task message was sent. Try again when the gateway is responsive.`, { cause });
    this.name = 'KanbanPreSendCreateError';
  }
}

const hold = /\b(?:hold|held|blocked|paused?|waiting|stop(?:ped)?|manual|defer(?:red)?|backlog|no[- ]?(?:auto(?:run)?|retry)|do not (?:start|run|execute|dispatch|retry)|needs?[- ]approval|awaiting[- ]approval)\b/i;
const manualFileWork = /(disk|seagate|storage|move files|move stuff)/i;

export type LaunchRetry = {
  attempt: number;
  taskVersion: number;
} & ({ phase: 'launching' } | { phase: 'create-transport-no-send'; notBefore: number });

/** Retry-only queue: never select an unstarted card or infer phase from its error text. */
export function launchRetryCandidates(tasks: KanbanTask[], since: number, now = Date.now()): KanbanTask[] {
  if (!Number.isSafeInteger(since) || since <= 0) return [];
  if (tasks.some(t => t.status === 'in-progress' || t.run?.status === 'running')) return [];
  const done = new Set(tasks.filter(t => t.status === 'done').map(t => t.id));
  return tasks.filter(t => {
    const r = t.run;
    const retry = r?.launchRetry;
    if (t.status !== 'todo' || !t.creationId || !t.assignee?.startsWith('agent:') || t.createdBy !== 'operator') return false;
    if (t.createdAt < since && !t.labels.includes('auto-run')) return false;
    if (t.feedback.length || t.result || t.resultAt || t.sourceSessionKey || t.prerequisiteIds?.some(id => !done.has(id))) return false;
    if ([t.title, t.description, ...t.labels].some(s => s && hold.test(s.replaceAll('_', ' ')))) return false;
    if (manualFileWork.test([t.title, t.description].join(' '))) return false;
    if (r?.status !== 'error' || r.runId || r.childSessionKey || r.sessionId || r.resultUnavailable || r.launchUnconfirmed) return false;
    return retry?.phase === 'create-transport-no-send' && retry.taskVersion === t.version
      && Number.isInteger(retry.attempt) && retry.attempt >= 0 && retry.attempt < MAX_LAUNCH_RETRIES
      && Number.isSafeInteger(retry.notBefore) && retry.notBefore <= now;
  }).sort((a, b) => a.createdAt - b.createdAt);
}
