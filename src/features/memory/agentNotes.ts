/**
 * The notes of each agent as they were read last, and the one place that changes them.
 *
 * Reads and saves meet here. A read that began before a save, or before a newer read, never replaces what
 * came later: every read and every save claims a number, and an answer counts only while its number is the
 * newest. A read that loses to a save is made again, since it may have held news of other files. Saves of one
 * agent run one after the other, so each starts from what the last one left.
 *
 * An answer that reads as before changes nothing, not even an object, so an own save that comes back as an
 * event draws nothing again.
 */

import type { DayFile } from './dailyNotes';
import type { MemoryPlace } from './newMemory';
import { readNotes, writeMemory, writeNotes, type AgentNotes, type NotesFileName, type NotesText, type NotesWrite } from './notesApi';
import type { NotesPlan } from './notesEdit';

export interface HeldNotes {
  /** Null until they were read once. */
  notes: AgentNotes | null;
  /** This gateway does not offer them. */
  unavailable: boolean;
  /** Why the last read failed. The notes from before stay. */
  error: string | null;
  /** The first day that the notes here reach back to. */
  from: string | null;
  /** When somebody else last changed a file while it was held, or null where no event told. */
  changedAt: ReadonlyMap<NotesFileName, number | null>;
}

const NOTHING: HeldNotes = { notes: null, unavailable: false, error: null, from: null, changedAt: new Map() };
/** How many agents are held at once. Somebody goes back to a few, and each may be 2 MB. */
const AGENTS = 8;

const held = new Map<string, HeldNotes>();
/** The oldest day that was asked for. Later reads ask for as much. */
const asked = new Map<string, string>();
const listeners = new Set<() => void>();

/** Goes up with every read and save of any agent. */
let revisions = 0;
const newest = new Map<string, number>();
const reads = new Map<string, number>();
const saves = new Map<string, Promise<unknown>>();

export function claimMemoryRevision(agentId: string): number {
  revisions += 1;
  newest.set(agentId, revisions);
  return revisions;
}

export function isLatestMemoryRevision(agentId: string, revision: number): boolean {
  return newest.get(agentId) === revision;
}

export function notesOf(agentId: string): HeldNotes {
  return held.get(agentId) ?? NOTHING;
}

export function watchNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function hold(agentId: string, change: Partial<HeldNotes>): void {
  const before = notesOf(agentId);
  const next = { ...before, ...change };
  if ((Object.keys(next) as (keyof HeldNotes)[]).every((key) => next[key] === before[key]) && held.has(agentId)) return;
  held.delete(agentId);
  held.set(agentId, next);
  for (const other of held.keys()) {
    if (held.size <= AGENTS) break;
    if (other === agentId) continue;
    held.delete(other);
    asked.delete(other);
  }
  for (const listener of listeners) listener();
}

const sameDay = (a: DayFile, b: DayFile) => a.file === b.file && a.content === b.content && (a.cut === true) === (b.cut === true);

/** What was read, with the objects from before wherever they say the same. */
function merged(before: AgentNotes | null, read: AgentNotes): AgentNotes {
  if (!before) return read;
  const known = new Map(before.days.map((day) => [day.file, day]));
  const days = read.days.map((day) => {
    const old = known.get(day.file);
    return old && sameDay(old, day) ? old : day;
  });
  const sameDays = days.length === before.days.length && days.every((day, i) => day === before.days[i]);
  if (sameDays && read.memory === before.memory && read.older === before.older && read.daily === before.daily) return before;
  return { ...read, days: sameDays ? before.days : days };
}

/** The files that read differently now. Own saves are held already, so these were changed by somebody else. */
function changedFiles(before: AgentNotes | null, now: AgentNotes): NotesFileName[] {
  if (!before || before === now) return [];
  const known = new Map(before.days.map((day) => [day.file, day]));
  const days = now.days.filter((day) => known.has(day.file) && known.get(day.file) !== day).map(({ file }) => file);
  return before.memory === now.memory ? days : [null, ...days];
}

/** Reads an agent's notes, back to `from` or as far back as was asked before. `at` is when an event said they changed. */
export async function loadNotes(agentId: string, from: string | null = null, at: number | null = null): Promise<void> {
  const before = asked.get(agentId);
  const first = from !== null && (before === undefined || from < before) ? from : before ?? from;
  if (first !== null) asked.set(agentId, first);
  const revision = claimMemoryRevision(agentId);
  reads.set(agentId, revision);
  let change: Partial<HeldNotes>;
  try {
    const answer = await readNotes(agentId, first);
    if (answer === 'unavailable') change = { unavailable: true, error: null };
    else {
      const { notes: old, changedAt } = notesOf(agentId);
      const notes = merged(old, answer);
      const files = changedFiles(old, notes);
      change = {
        notes, from: first, unavailable: false, error: null,
        changedAt: files.length === 0 ? changedAt : new Map([...changedAt, ...files.map((file) => [file, at] as const)]),
      };
    }
  } catch (err) {
    change = { error: (err as Error).message || 'Nerve did not answer.' };
  }
  const waitedFor = reads.get(agentId) === revision;
  if (waitedFor) reads.delete(agentId);
  if (isLatestMemoryRevision(agentId, revision)) hold(agentId, change);
  // A save was faster, so this answer is of no use, and no newer read is on its way
  else if (waitedFor) await loadNotes(agentId, null, at);
}

const textOf = (agentId: string, file: NotesFileName): NotesText | null => {
  const { notes } = notesOf(agentId);
  if (!notes) return null;
  if (file === null) return notes.memory === null ? null : { text: notes.memory, cut: false };
  const day = notes.days.find((entry) => entry.file === file);
  return day ? { text: day.content, cut: day.cut === true } : null;
};

/** Puts the text of one file in place. Null when it is not there any more. */
function holdText(agentId: string, file: NotesFileName, now: NotesText | null): void {
  const { notes } = notesOf(agentId);
  if (!notes) return;
  const next = file === null
    ? { ...notes, memory: now?.text ?? null }
    : {
      ...notes,
      days: notes.days.flatMap((day) => {
        if (day.file !== file) return [day];
        return now ? [{ date: day.date, file, content: now.text, ...(now.cut ? { cut: true } : {}) }] : [];
      }),
    };
  claimMemoryRevision(agentId);
  hold(agentId, { notes: merged(notes, next) });
}

/** Reads one file again, for a save that met a newer text. */
async function readAgain(agentId: string, file: NotesFileName): Promise<NotesText | null> {
  const answer = await readNotes(agentId, asked.get(agentId) ?? null);
  if (answer === 'unavailable') throw new Error('The gateway you are connected to does not offer it any more.');
  if (file === null) return answer.memory === null ? null : { text: answer.memory, cut: false };
  const day = answer.days.find((entry) => entry.file === file);
  return day ? { text: day.content, cut: day.cut === true } : null;
}

/** Runs after the saves of this agent that were asked for before. */
function inTurn(agentId: string, save: () => Promise<NotesWrite>): Promise<NotesWrite> {
  const turn = (saves.get(agentId) ?? Promise.resolve()).then(save);
  const settled = turn.catch(() => {});
  saves.set(agentId, settled);
  void settled.then(() => { if (saves.get(agentId) === settled) saves.delete(agentId); });
  return turn;
}

/** Writes what `planOn` makes of a file. `onWritten` hears of it in the same moment as the page. */
export function saveNotes(
  agentId: string, file: NotesFileName, planOn: (text: string) => NotesPlan, onWritten?: (write: NotesWrite) => void,
): Promise<NotesWrite> {
  return inTurn(agentId, async () => {
    const before = textOf(agentId, file);
    if (!before) return { result: 'changed', now: null };
    const write = await writeNotes({ agentId, file, text: before.text, readAgain: () => readAgain(agentId, file) }, planOn);
    if (write.result === 'saved' || write.result === 'same') onWritten?.(write);
    return kept(agentId, file, write);
  });
}

/** Holds the text that a save left or met. */
function kept(agentId: string, file: NotesFileName, write: NotesWrite): NotesWrite {
  if (write.result !== 'failed' && write.now !== undefined) holdText(agentId, file, write.now);
  return write;
}

/** Adds a memory to MEMORY.md, under a section that is there or a new one. */
export function addMemory(agentId: string, place: MemoryPlace, typed: string): Promise<NotesWrite> {
  return inTurn(agentId, async () => {
    const before = textOf(agentId, null)?.text ?? null;
    return kept(agentId, null, await writeMemory({ agentId, text: before, readAgain: () => readAgain(agentId, null) }, place, typed));
  });
}

/** Forget everything (tests). */
export function resetNotes(): void {
  held.clear();
  asked.clear();
  newest.clear();
  reads.clear();
  saves.clear();
  for (const listener of listeners) listener();
}
