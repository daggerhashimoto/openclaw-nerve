/**
 * Unsaved scratchpad text in localStorage, so a reload does not lose it. Both keys are cleared on
 * sign-out (see `src/pwa/session.ts`).
 */
import type { NoteEdit } from './types';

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

export const readDraft = () => read(DRAFT_KEY);
export const writeDraft = (text: string) => write(DRAFT_KEY, text);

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
