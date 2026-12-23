/**
 * Reads an agent's notes as they are written, and writes one change at a time.
 *
 * A save sends the smallest range that changes, with what stood there. When somebody else wrote first,
 * the server refuses it; then the file is read again and the same change is worked out on the newer text.
 * It only comes back as `changed` when the line itself no longer reads as it did.
 *
 * It keeps nothing between two calls. What is held for the page, and in which order saves run, is
 * `agentNotes.ts`.
 */

import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import type { DayFile } from './dailyNotes';
import { findLine, planChange, type NotesPlan, type NotesUndo } from './notesEdit';
import { planMemory, type MemoryPlace } from './newMemory';
import { parseNotes } from './notesFile';

/** `GET /api/memories/text`. */
export interface AgentNotes {
  /** The text of MEMORY.md, or null when there is none. */
  memory: string | null;
  /** The files of `memory/`, the newest day first and the ones without a date last. */
  days: DayFile[];
  /** There are older days than the ones here. */
  older: boolean;
  /** `unavailable` when the workspace is on another machine: then only MEMORY.md can be read. */
  daily: 'ok' | 'unavailable';
}

/** Which file: the name of a daily one without `.md`, or null for MEMORY.md. */
export type NotesFileName = string | null;

/** A file's text as the server has it now. */
export interface NotesText {
  text: string;
  cut: boolean;
}

export type NotesWrite =
  /** Written. `now` is the file as it reads since, and `undo` takes the change back. */
  | { result: 'saved'; now: NotesText; undo: NotesUndo }
  /** There was nothing to write. `now` is there when the file was read again, and null when it is gone. */
  | { result: 'same'; now?: NotesText | null }
  /** The line no longer reads as it did, and nothing was written. */
  | { result: 'changed'; now?: NotesText | null }
  /** Nothing was written, for this reason. */
  | { result: 'failed'; reason: string };

/** Under which name the answer "not offered here" to an agent's notes is remembered. */
export function memoryRouteKey(agentId: string): string {
  return `/api/memories/text?agentId=${agentId}`;
}

/** How often a save is worked out again while others keep writing to the same file. */
const TRIES = 4;

const reasonOf = (body: unknown, status: number) => {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error !== '' ? error : `HTTP ${status}`;
};

/** Throws with the reason when they cannot be read. `unavailable` when this gateway does not offer them. */
export async function readNotes(agentId: string, from: string | null, signal?: AbortSignal): Promise<AgentNotes | 'unavailable'> {
  const params = new URLSearchParams({ agentId, ...(from === null ? {} : { from }) });
  const res = await fetchGatewayRoute(`/api/memories/text?${params}`, { signal }, memoryRouteKey(agentId));
  const body = await res.json().catch(() => null) as (Partial<AgentNotes> & { ok?: boolean }) | null;
  if (isGatewayUnsupported(body)) return 'unavailable';
  if (!res.ok || !body?.ok || !Array.isArray(body.days)) throw new Error(reasonOf(body, res.status));
  return {
    memory: typeof body.memory === 'string' ? body.memory : null,
    days: body.days, older: body.older === true, daily: body.daily === 'unavailable' ? 'unavailable' : 'ok',
  };
}

/** Whether a text shows that a change reached it, for a save whose answer got lost. */
function arrived(text: string, wanted: string, undo: NotesUndo): boolean {
  if (text === wanted) return true;
  const { back } = undo;
  if (back.kind === 'restore') return findLine(parseNotes(text), back.line) === null;
  if (back.kind === 'forget' || back.kind === 'revert') return findLine(parseNotes(text), back.line) !== null;
  // What was deleted is gone when it cannot be deleted once more
  if ('opened' in back && back.opened === '') return planChange(text, undo.done).result !== 'edit';
  return planChange(text, back).result !== 'changed';
}

interface Target {
  agentId: string;
  file: NotesFileName;
  /** The file as it was read last. */
  text: string;
  /** Reads the file again: null when it is not there. Throws when it cannot be read. */
  readAgain: () => Promise<NotesText | null>;
}

const sendJson = (url: string, method: 'POST' | 'PUT', body: unknown) => fetch(url, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const REFUSED = 'The gateway you are connected to takes no changes to it.';
const BUSY = 'The file keeps changing.';

/** Writes what `planOn` makes of the file, worked out again on every newer text it meets. */
export async function writeNotes({ agentId, file, text, readAgain }: Target, planOn: (text: string) => NotesPlan): Promise<NotesWrite> {
  let now: NotesText = { text, cut: false };
  for (let tries = 0; tries < TRIES; tries++) {
    const planned = planOn(now.text);
    if (planned.result !== 'edit') return tries === 0 ? { result: planned.result } : { result: planned.result, now };
    const { edit, undo } = planned;

    let res: Response | null = null;
    let body: { ok?: boolean; content?: string; cut?: boolean } | null = null;
    let lost: unknown = null;
    try {
      res = await sendJson('/api/memories/text', 'PUT', { agentId, file, ...edit });
      body = await res.json();
    } catch (err) {
      lost = err;
    }
    if (res?.ok && body?.ok && typeof body.content === 'string') {
      return { result: 'saved', now: { text: body.content, cut: body.cut === true }, undo };
    }
    if (isGatewayUnsupported(body)) return { result: 'failed', reason: REFUSED };
    // Without an answer nobody knows whether it was written, so the file has to tell
    const unknown = lost !== null || (res?.ok === true);
    const outdated = res?.status === 409 || res?.status === 404 || (res?.status === 400 && edit.baseContent === '');
    if (!unknown && !outdated) return { result: 'failed', reason: reasonOf(body, res?.status ?? 0) };

    let again: NotesText | null;
    try {
      again = await readAgain();
    } catch (err) {
      return { result: 'failed', reason: ((lost ?? err) as Error).message };
    }
    if (again === null) return { result: 'changed', now: null };
    if (unknown) {
      return arrived(again.text, planned.text, undo)
        ? { result: 'saved', now: again, undo }
        : { result: 'failed', reason: lost instanceof Error ? lost.message : 'Nerve gave no answer.' };
    }
    now = again;
  }
  return { result: 'failed', reason: BUSY };
}

/**
 * Adds a memory to MEMORY.md. It goes through the route that also hands it to the agent's own search,
 * unless that one would put it somewhere else: under the first of two sections of one name, or into a
 * block that stands open at the end of the section.
 */
export async function writeMemory(
  { agentId, text: read, readAgain }: Omit<Target, 'file' | 'text'> & { text: string | null }, place: MemoryPlace, typed: string,
): Promise<NotesWrite> {
  const planned = planMemory(read, place, typed);
  if (planned.result !== 'post') return writeNotes({ agentId, file: null, text: read ?? '', readAgain }, planned.planOn);

  let res: Response | null = null;
  let body: { ok?: boolean } | null = null;
  let lost: unknown = null;
  try {
    res = await sendJson('/api/memories', 'POST', { agentId, section: planned.section, text: planned.text });
    body = await res.json();
  } catch (err) {
    lost = err;
  }
  if (res?.ok && body?.ok) {
    // The answer has no text. Unless somebody else wrote too, the file reads as it was worked out.
    const now = await readAgain().catch(() => null);
    return { result: 'saved', now: now ?? { text: planned.after, cut: false }, undo: planned.undo };
  }
  if (isGatewayUnsupported(body)) return { result: 'failed', reason: REFUSED };
  if (lost === null && res?.ok !== true) return { result: 'failed', reason: reasonOf(body, res?.status ?? 0) };
  try {
    const now = await readAgain();
    if (now && now.text !== read && arrived(now.text, planned.after, planned.undo)) return { result: 'saved', now, undo: planned.undo };
  } catch {
    /* The reason that came first says it */
  }
  return { result: 'failed', reason: lost instanceof Error ? lost.message : 'Nerve gave no answer.' };
}
