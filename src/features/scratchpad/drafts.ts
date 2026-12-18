/**
 * Unsaved scratchpad text in localStorage, so a reload does not lose it. All keys are cleared on
 * sign-out (see `src/pwa/session.ts`).
 */
import type { NoteEdit, OutboxNote } from './types';

export const SCRATCHPAD_STORAGE_PREFIX = 'nerve:scratchpad:';
const DRAFT_KEY = `${SCRATCHPAD_STORAGE_PREFIX}draft`;
const EDITS_KEY = `${SCRATCHPAD_STORAGE_PREFIX}edits`;

function read(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function write(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Storage is full or blocked: the text is still in the open field.
  }
}

/** The ID belongs to this exact text, not to later notes written in the same field. */
export function readPending(source: string): OutboxNote | null {
  try {
    const raw = read(`${SCRATCHPAD_STORAGE_PREFIX}pending:${source}`);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Partial<OutboxNote>;
    if (typeof entry.id === 'string' && typeof entry.text === 'string' && typeof entry.createdAt === 'number') {
      return { id: entry.id, text: entry.text, createdAt: entry.createdAt };
    }
  } catch {
    // No usable retry information. The draft is stored separately.
  }
  return null;
}

export function writePending(source: string, entry: OutboxNote | null): void {
  write(`${SCRATCHPAD_STORAGE_PREFIX}pending:${source}`, entry ? JSON.stringify(entry) : '');
}

export const readDraft = () => read(DRAFT_KEY);
export function writeDraft(text: string): void {
  write(DRAFT_KEY, text);
  if (!text) writePending('draft', null);
}

export function readEdits(): Record<string, NoteEdit> {
  try {
    const raw = JSON.parse(read(EDITS_KEY) || '{}') as Record<string, Partial<NoteEdit> | null>;
    return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, NoteEdit] => (
      typeof entry[1]?.text === 'string' && typeof entry[1].baseText === 'string' && typeof entry[1].version === 'number'
    )));
  } catch {
    return {};
  }
}

export function writeEdits(edits: Record<string, NoteEdit>): void {
  write(EDITS_KEY, Object.keys(edits).length > 0 ? JSON.stringify(edits) : '');
}
