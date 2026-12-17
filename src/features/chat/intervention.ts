import type { Session } from '@/types';

export type InputAction = 'steer' | 'now' | 'dismiss';

export interface PendingInput {
  id: string;
  runId?: string;
  preview: string;
  attachments: number;
  state: 'queued' | 'waiting' | 'cancelled' | 'revoked' | 'unknown';
  now?: 'available' | 'blocked';
  tools: string[];
  reason?: string;
  note?: string;
  locked?: boolean;
}

type InputReceipt = { runId: string; state?: string; consumedByEventId?: string; queued?: boolean; cancelled?: boolean };
type PendingRow = {
  id?: string; runId?: string; state?: string; queued?: boolean; endCause?: string;
  steerNow?: { status?: string; tools?: unknown }; steerOutcome?: { status?: string; reason?: string };
  message?: {
    role?: string; display?: boolean; content?: unknown;
    __openclaw?: {
      requesterOrigin?: { operatorProfileId?: string }; senderIdentity?: { type?: string; id?: string };
      media?: unknown[];
    };
  };
};

export interface InterventionRead {
  sessionId?: string;
  sessionKey?: string;
  sessionInfo?: Session;
  inFlightRun?: { runId?: string };
  pendingInputs?: { items?: PendingRow[]; nextBefore?: number; total?: number };
  inputReceipts?: InputReceipt[];
  inputConsumptions?: InputReceipt[];
}

export function validId(id: unknown): id is string {
  return typeof id === 'string' && Boolean(id.trim()) && id === id.trim();
}

export function writable(row: Session): boolean {
  return !row.sendDisabledReason && (!row.invitedAccess || row.invitedAccess === 'send') &&
    (!row.sharingRole || ['admin', 'owner', 'member'].includes(row.sharingRole));
}

function preview(message: NonNullable<PendingRow['message']>) {
  const body = message.content;
  const blocks = Array.isArray(body) ? body : [];
  const text = typeof body === 'string' ? body :
    blocks.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join(' ');
  const attachments = Math.max(
    Array.isArray(message.__openclaw?.media) ? message.__openclaw.media.length : 0,
    blocks.filter(part => part?.type === 'image' || part?.type === 'file').length,
  );
  const clean = text.split('<nerve-upload-manifest>', 1)[0].trim();
  return { preview: clean.slice(0, 200) + (clean.length > 200 ? '…' : ''), attachments };
}

// A shared transcript is not an ownership list. Accept a local submission
// identity or Gateway-projected profile; explicit foreign provenance wins.
function owned(row: PendingRow, local: ReadonlySet<string>, profile?: string) {
  const meta = row.message?.__openclaw;
  const origin = meta?.requesterOrigin?.operatorProfileId;
  const sender = meta?.senderIdentity;
  if (sender && sender.type !== 'profile') return false;
  if ((origin && origin !== profile) || (sender && sender.id !== profile)) return false;
  return Boolean((profile && (origin === profile || sender?.id === profile)) || (row.runId && local.has(row.runId)));
}

export function queueReason(reason?: string) {
  switch (reason) {
    case 'busy': return 'Another operation is in progress.';
    case 'target_ended': return 'The reply ended.';
    case 'no_active_run': return 'No active reply.';
    case 'incompatible': return 'Reply settings or policy differ.';
    case 'unavailable':
    case 'delivery_unavailable': return 'This reply cannot take the input now.';
    default: return 'Still in the queue.';
  }
}

/** Only an exact consumed receipt retires an unseen submission as delivered.
 * History pages are bounded; disappearance from the display page proves nothing. */
export function reconcileInputs(
  read: InterventionRead, previous: PendingInput[], local: ReadonlySet<string>,
  profile?: string, ownOnly = false, olderPage = false,
) {
  const items = read.pendingInputs?.items;
  const before = read.pendingInputs?.nextBefore;
  // An older page, or a list with more pages, does not say that an input it leaves out is gone.
  const partial = olderPage || (Number.isSafeInteger(before) && before! > 0);
  const seen = new Set<string>();
  const rows: PendingInput[] = [];
  const consumed = new Set<string>();
  const cancelled = new Set<string>();
  const receipts = Array.isArray(read.inputReceipts) ? read.inputReceipts : [];
  const compat = Array.isArray(read.inputConsumptions) ? read.inputConsumptions : [];
  for (const receipt of receipts) {
    if (!validId(receipt?.runId)) continue;
    if (receipt.state === 'consumed' && validId(receipt.consumedByEventId)) consumed.add(receipt.runId);
    else if (receipt.state === 'pending' && receipt.cancelled === true) cancelled.add(receipt.runId);
  }
  if (read.inputReceipts === undefined) {
    for (const receipt of compat) {
      if (validId(receipt?.runId) && validId(receipt.consumedByEventId)) consumed.add(receipt.runId);
    }
  }
  for (const item of Array.isArray(items) ? items : []) {
    if (!validId(item?.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    const message = item.message;
    if (!message || message.role !== 'user' || message.display === false) continue;
    const revoked = item.state === 'cancelled' && item.endCause === 'revoked';
    if (ownOnly ? !revoked : !owned(item, local, profile)) continue;
    const runId = validId(item.runId) && item.runId.length <= 256 ? item.runId : undefined;
    if (runId && consumed.has(runId)) continue;
    if (item.state !== 'queued' && item.state !== 'cancelled') continue;
    if (runId && cancelled.has(runId) && item.state !== 'cancelled') continue;
    const state = item.state === 'cancelled' ? revoked ? 'revoked' : 'cancelled' :
      item.queued === true ? 'queued' : 'waiting';
    const projection = item.steerNow;
    const tools = Array.isArray(projection?.tools) ? projection.tools.filter(validId).slice(0, 8) : [];
    const now = state === 'waiting' && Array.isArray(projection?.tools) &&
      (projection.status === 'available' || projection.status === 'blocked') ? projection.status : undefined;
    const prev = previous.find(row => row.runId === runId && row.id === item.id);
    const same = prev && state === prev.state && now === prev.now;
    rows.push({ id: item.id, runId, state, ...preview(message), now, tools,
      reason: state === 'queued' && item.steerOutcome?.status === 'queued' ? queueReason(item.steerOutcome.reason) : undefined,
      note: same ? prev.note : undefined, locked: same ? prev.locked : false });
  }
  // A fast steer may be consumed before its first display snapshot.
  let confirmed = [...local].filter(id => consumed.has(id) && !previous.some(item => item.runId === id)).length;
  if (!ownOnly) {
    for (const old of previous) {
      if (!old.runId || old.state === 'cancelled' || old.state === 'revoked') continue;
      if (consumed.has(old.runId)) { confirmed++; continue; }
      if (seen.has(old.id) || cancelled.has(old.runId) || rows.some(row => row.runId === old.runId)) continue;
      if (partial) { rows.push(old); continue; }
      rows.push({ ...old, state: 'unknown', locked: true, now: undefined, reason: undefined,
        note: 'Waiting for a delivery receipt. Do not resend.' });
    }
  }
  return { rows: rows.slice(0, 50), confirmed };
}

export function actionsFor(row: PendingInput, methods: ReadonlySet<string>, active: boolean): InputAction[] {
  if (row.locked) return [];
  if (row.state === 'cancelled') return methods.has('chat.pendingInputs.dismiss') ? ['dismiss'] : [];
  if (!row.runId) return [];
  if (row.state === 'waiting' && row.now === 'available' && methods.has('chat.steerNow')) return ['now'];
  if (row.state !== 'queued') return [];
  const result: InputAction[] = [];
  if (active && methods.has('chat.steerNow')) result.push('steer');
  // Never cancel with chat.abort: promotion can race withdrawal and there
  // is no negotiated guarantee of discardPendingInput-only semantics.
  return result;
}

export function inputRequest(sessionKey: string, sessionId: string, row: PendingInput, action: InputAction) {
  const target = { sessionKey, sessionId };
  if (action === 'dismiss') return { method: 'chat.pendingInputs.dismiss', params: { ...target, inputIds: [row.id] } };
  return { method: 'chat.steerNow',
    params: { ...target, runId: row.runId, ...(action === 'steer' ? { retryQueued: true } : {}) } };
}

export function inputOutcome(action: InputAction, result: unknown) {
  const value = result as { status?: string; reason?: string; tools?: string[]; aborted?: boolean } | undefined;
  if (action === 'steer') {
    if (value?.status === 'accepted') return 'Steer accepted. Waiting for receipt…';
    if (value?.status === 'queued') return queueReason(value.reason);
  }
  if (action === 'now') {
    if (value?.status === 'interrupted') return 'Interruption requested. Background commands may continue. Waiting for receipt…';
    if (value?.status === 'idle') return 'No wait to interrupt. Waiting for receipt…';
    if (value?.status === 'blocked') return 'Cannot safely interrupt this wait.';
    if (value?.status === 'unavailable') return 'This runtime cannot interrupt the wait.';
  }
  if (value?.status === 'settled') return 'No longer pending. Checking receipt…';
  return 'Outcome unknown. Do not resend.';
}
