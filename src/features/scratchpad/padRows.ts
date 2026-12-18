import type { PadState } from './notesStore';
import type { Note } from './types';

/** One row of the pad: a note, or a note that has not reached the server, or an edit whose note is gone. */
export interface PadRow {
  id: string;
  note?: Note;
  unsent?: PadState['outbox'][number];
}

/** Fold case and accents, Turkish dotted and dotless i included, so "istanbul" finds "İstanbul". */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i');
}

/** The rows to show: pinned first, then newest first. A note being edited is never filtered out. */
export function padRows(state: PadState, archived: boolean, query: string): PadRow[] {
  const wanted = foldText(query.trim());
  const matches = (text: string) => !wanted || foldText(text).includes(wanted);
  const ids = new Set(state.notes.map((note) => note.id));

  const rows: Array<PadRow & { pinned: boolean; createdAt: number }> = state.notes
    .filter((note) => note.id in state.edits || ((note.archivedAt !== null) === archived && matches(note.text)))
    .map((note) => ({ id: note.id, note, pinned: note.pinned, createdAt: note.createdAt }));
  if (!archived) {
    for (const unsent of state.outbox) {
      if (!ids.has(unsent.id) && matches(unsent.text)) {
        rows.push({ id: unsent.id, unsent, pinned: false, createdAt: unsent.createdAt });
      }
    }
  }
  rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));

  const orphans = state.status === 'ready' ? Object.keys(state.edits).filter((id) => !ids.has(id)) : [];
  return [...orphans.map((id) => ({ id })), ...rows];
}

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const dayAndYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** When a note was written: the time today, the day before that, the year only when it is another one. */
export function noteTime(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return clock.format(date);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday ${clock.format(date)}`;
  return date.getFullYear() === today.getFullYear() ? `${day.format(date)} ${clock.format(date)}` : dayAndYear.format(date);
}
