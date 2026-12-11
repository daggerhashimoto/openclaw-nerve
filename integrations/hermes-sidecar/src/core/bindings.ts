/**
 * Which Hermes rows belong to which send.
 *
 * Hermes stores no client message id or run id on its rows. The sidecar
 * keeps that link itself, in the send map:
 *
 * - each send records its floor before it is posted: the newest row id in the session then. Its
 *   own rows are newer, and no newer than the floor of the next send in the session (runs in one
 *   session never overlap: the sidecar queues them). So an older turn with the same words, in a
 *   conversation imported from Hermes, is not taken for the send's prompt, nor is a later send's
 *   prompt. A send whose POST got no answer keeps its first floor when it is sent again (Hermes
 *   may hold its prompt), so a turn with its words made outside the sidecar in between can be;
 * - a send's prompt row is the first unbound user row in that window whose text has the digest
 *   the send recorded (`bindPrompts`, run on every history read so a prompt shows its idempotency
 *   key while its run still goes);
 * - when a run ends, the read after it records the span of rows the run wrote and the reply that
 *   ended it (`recordRunRows`).
 *
 * A run's rows are the rows from its prompt up to the next prompt. A steer delivered into a run is a `user` row with
 * `display_kind: 'steer'` (as captured from Hermes v1.0.0): it belongs to the run, not a new prompt.
 */
import { createHash } from 'node:crypto';
import type { HermesMessageRow } from '../hermes/types.js';
import { textOf, type Bindings, type RowBinding } from '../mapping/transcript.js';
import type { SendRecord, SidecarState } from '../state/store.js';

export function digestText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

/** A user row that starts a turn; a steer is part of the turn it was sent into. */
function isPrompt(row: HermesMessageRow): boolean {
  return row.role === 'user' && row.display_kind !== 'steer';
}

const POSTED = new Set(['posting', 'running', 'completed', 'cancelled', 'failed', 'interrupted', 'lost']);

/**
 * The row ids a send's own rows can have: above its floor, and up to the floor of the next send
 * posted in the session. A send from before floors were recorded falls back to the session's last
 * bound row, with no upper bound.
 *
 * "Next" is by reservation (`createdAt`), not by floor: a send whose POST got no answer keeps its
 * first floor when it is sent again, under a new reservation, so the sends posted in between do
 * not cap it; and a send in main's new session (floor 0, after Hermes deleted the old one) is not
 * capped by the floors of the old session's sends, which came before it.
 */
function windowOf(state: SidecarState, send: SendRecord): { low: number; high: number } {
  const floor = send.floorRowId ?? null;
  if (floor === null) return { low: state.session(send.sessionKey)?.lastBoundRowId ?? 0, high: Number.POSITIVE_INFINITY };
  let high = Number.POSITIVE_INFINITY;
  for (const other of state.sendsForSession(send.sessionKey)) {
    const next = other.floorRowId ?? null;
    if (other.key !== send.key && other.createdAt > send.createdAt && next !== null && next > floor) high = Math.min(high, next);
  }
  return { low: floor, high };
}

/** Prompt rows bound to sends other than `send`. */
function promptsOfOthers(state: SidecarState, send: SendRecord): Set<number> {
  const taken = new Set<number>();
  for (const other of state.sendsForSession(send.sessionKey)) {
    if (other.key !== send.key && other.userRowId !== null) taken.add(other.userRowId);
  }
  return taken;
}

/**
 * Whether `row` could be another send's prompt as well: an unbound posted send with the same words
 * whose window holds it. Only a send whose POST got no answer keeps a floor that lets two windows
 * overlap like this (sends without floors are left as they were).
 */
function contested(state: SidecarState, send: SendRecord, row: HermesMessageRow): boolean {
  for (const other of state.sendsForSession(send.sessionKey)) {
    if (other.key === send.key || other.userRowId !== null || !POSTED.has(other.status)) continue;
    // A send known never to have reached Hermes owns no row (one that failed before its POST); a
    // POST with no answer, or one being posted, may
    if (other.hermesRunId === null && other.status !== 'lost' && other.status !== 'posting') continue;
    if (other.textDigest !== send.textDigest || (other.floorRowId ?? null) === null) continue;
    const { low, high } = windowOf(state, other);
    if (row.id > low && row.id <= high) return true;
  }
  return false;
}

/**
 * Whether `rows` hold every row of the session after `low`: the read reached the conversation's
 * start (`complete`), or holds a row at or below `low`. Only then is the first prompt with a send's
 * words in its window known to be the first one after its floor.
 */
function reaches(rows: readonly HermesMessageRow[], low: number, complete: boolean): boolean {
  return complete || rows.some((row) => row.id <= low);
}

/**
 * Bind the prompts of posted sends in `sessionKey` to user rows among `rows`. A send whose rows the
 * read may not hold from its floor on is bound only when the prompt cannot be another send's too:
 * an ambiguous binding is left unset for a read that reaches further back.
 */
export function bindPrompts(state: SidecarState, sessionKey: string, rows: readonly HermesMessageRow[], read: { complete?: boolean } = {}): void {
  const entry = state.session(sessionKey);
  if (!entry) return;
  const pending = state.sendsForSession(sessionKey)
    .filter((send) => send.userRowId === null && send.hermesRunId !== null && POSTED.has(send.status))
    .sort((a, b) => a.createdAt - b.createdAt);
  if (pending.length === 0) return;
  const prompts = rows.filter(isPrompt).sort((a, b) => a.id - b.id);
  if (prompts.length === 0) return;
  let lastBound = entry.lastBoundRowId;
  for (const send of pending) {
    const { low, high } = windowOf(state, send);
    const taken = promptsOfOthers(state, send);
    const match = prompts.find((row) => row.id > low && row.id <= high && !taken.has(row.id)
      && digestText(textOf(row.content)) === send.textDigest);
    if (!match) continue;
    const legacy = (send.floorRowId ?? null) === null;
    if (!legacy && !reaches(rows, low, read.complete === true) && contested(state, send, match)) continue;
    lastBound = Math.max(lastBound, match.id);
    state.putSend({ ...send, userRowId: match.id });
  }
  if (lastBound !== entry.lastBoundRowId) state.putSession({ ...entry, lastBoundRowId: lastBound });
}

/**
 * After a run ended: find its prompt row, the span of rows it wrote, and the reply that ended it.
 * Returns that reply row, if any.
 *
 * The prompt is the first prompt in the send's window with its words. A prompt with other words
 * (Hermes stored it differently) is taken only as the first prompt after the floor, and only when
 * `read.complete` (the read holds the start of the conversation) or the rows reach back to the
 * floor, so that first prompt is in them. A read that holds none of the run's rows changes nothing.
 */
export function recordRunRows(
  state: SidecarState,
  sendNow: SendRecord,
  rows: readonly HermesMessageRow[],
  read: { complete: boolean } = { complete: false },
): HermesMessageRow | null {
  // The session's sends that are still unbound take their own prompts first, oldest first: a
  // resent send keeps its first floor, so an earlier send with the same words (whose own read
  // failed) has its prompt inside the resent one's window
  bindPrompts(state, sendNow.sessionKey, rows, read);
  const send = state.send(sendNow.key) ?? sendNow;
  const entry = state.session(send.sessionKey);
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  const { low, high } = windowOf(state, send);
  const own = sorted.filter((row) => row.id > low && row.id <= high);
  let userRowId = send.userRowId;
  if (userRowId === null) {
    const taken = promptsOfOthers(state, send);
    const prompts = own.filter((row) => isPrompt(row) && !taken.has(row.id));
    const reachesFloor = reaches(sorted, low, read.complete);
    let match = prompts.find((row) => digestText(textOf(row.content)) === send.textDigest);
    // Another unbound send's prompt may be this one: leave it unset for a read that reaches further
    if (match && !reachesFloor && (send.floorRowId ?? null) !== null && contested(state, send, match)) match = undefined;
    userRowId = match?.id ?? (reachesFloor ? prompts[0]?.id ?? null : null);
  }
  if (userRowId === null) return null;
  const span: HermesMessageRow[] = [];
  for (const row of own) {
    if (row.id < userRowId) continue;
    if (row.id > userRowId && isPrompt(row)) break;
    span.push(row);
  }
  // Only later turns in the read: no new word on this run, so what was bound stays
  if (span.length === 0) return null;
  const lastRowId = Math.max(span[span.length - 1].id, send.lastRowId ?? 0);
  let terminal: HermesMessageRow | null = null;
  if (send.status === 'completed' || send.status === 'cancelled' || send.status === 'interrupted') {
    // The newest reply after the last tool call: narration beside a tool call never ended a run
    for (let i = span.length - 1; i >= 0; i--) {
      const row = span[i];
      if (isPrompt(row) || (row.role === 'assistant' && Array.isArray(row.tool_calls) && row.tool_calls.length > 0)) break;
      if (row.role === 'assistant' && row.display_kind !== 'hidden' && textOf(row.content).trim()) {
        terminal = row;
        break;
      }
    }
  }
  state.putSend({ ...send, userRowId, lastRowId, terminalRowId: terminal?.id ?? null });
  if (entry && lastRowId > entry.lastBoundRowId) state.putSession({ ...entry, lastBoundRowId: lastRowId });
  return terminal;
}

/**
 * The binding of each row id in a session: the send whose span holds it. A run still going owns
 * every row after its prompt; a settled run the rows up to the last one it wrote.
 */
export function bindingsFor(state: SidecarState, sessionKey: string): Bindings {
  const sends = state.sendsForSession(sessionKey)
    .filter((send): send is SendRecord & { userRowId: number } => send.userRowId !== null)
    .sort((a, b) => a.userRowId - b.userRowId);
  if (sends.length === 0) return () => null;
  const live = (send: SendRecord) => send.status === 'running' || send.status === 'posting';
  return (rowId: number): RowBinding | null => {
    // The send with the greatest prompt row id at or below rowId
    let lo = 0;
    let hi = sends.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sends[mid].userRowId <= rowId) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0) return null;
    const send = sends[found];
    if (rowId === send.userRowId) return { promptOf: send.key, runId: send.key };
    const inSpan = send.lastRowId !== null ? rowId <= send.lastRowId : live(send);
    if (!inSpan) return null;
    return { runId: send.key, ...(rowId === send.terminalRowId ? { terminal: true } : {}) };
  };
}
