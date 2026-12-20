/**
 * Unsaved scratchpad text in localStorage, so a reload does not lose it. All keys are cleared on
 * sign-out (see `src/pwa/session.ts`).
 */
import type { NoteEdit, OutboxNote } from './types';

export const SCRATCHPAD_STORAGE_PREFIX = 'nerve:scratchpad:';
const DRAFT_KEY = `${SCRATCHPAD_STORAGE_PREFIX}draft`;
const LEGACY_EDITS_KEY = `${SCRATCHPAD_STORAGE_PREFIX}edits`;
const EDIT_PREFIX = `${SCRATCHPAD_STORAGE_PREFIX}edit:`;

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

const draftClearListeners = new Set<(savedText: string) => void>();

export const readDraft = () => read(DRAFT_KEY);
export function writeDraft(text: string): void {
  write(DRAFT_KEY, text);
  if (!text) writePending('draft', null);
}

/** Clears the stored draft if it still matches what was just saved, and tells any reopened box. */
export function clearSavedDraft(savedText: string): void {
  if (readDraft() !== savedText) return;
  writeDraft('');
  for (const listener of draftClearListeners) listener(savedText);
}

export function subscribeDraftClear(listener: (savedText: string) => void): () => void {
  draftClearListeners.add(listener);
  return () => { draftClearListeners.delete(listener); };
}

function isEdit(value: unknown): value is NoteEdit {
  const edit = value as Partial<NoteEdit> | null;
  return typeof edit?.text === 'string' && typeof edit.baseText === 'string' && typeof edit.version === 'number';
}

function parse(key: string): unknown {
  try {
    return JSON.parse(read(key) || 'null');
  } catch {
    return null;
  }
}

/** Move the old map once. A per-note copy may already be newer, or a previous migration interrupted. */
export function readEdits(): Record<string, NoteEdit> {
  const edits = new Map<string, NoteEdit>();
  const legacy = parse(LEGACY_EDITS_KEY);
  if (legacy && typeof legacy === 'object') {
    for (const [id, edit] of Object.entries(legacy)) {
      if (isEdit(edit)) edits.set(id, edit);
    }
  }
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key?.startsWith(EDIT_PREFIX)) continue;
      const edit = parse(key);
      if (isEdit(edit)) edits.set(key.slice(EDIT_PREFIX.length), edit);
    }
    if (legacy) {
      for (const [id, edit] of edits) {
        const key = EDIT_PREFIX + id;
        if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(edit));
      }
      localStorage.removeItem(LEGACY_EDITS_KEY);
    }
  } catch {
    // Keep the old map if there was not enough space to finish.
  }
  return Object.fromEntries(edits);
}

export function writeEdit(id: string, edit: NoteEdit | null): void {
  write(EDIT_PREFIX + id, edit ? JSON.stringify(edit) : '');
  if (edit) return;
  // An interrupted migration can leave a second copy in the old map.
  const legacy = parse(LEGACY_EDITS_KEY);
  if (!legacy || typeof legacy !== 'object' || !Object.hasOwn(legacy, id)) return;
  const remaining = Object.entries(legacy).filter(([key]) => key !== id);
  write(LEGACY_EDITS_KEY, remaining.length ? JSON.stringify(Object.fromEntries(remaining)) : '');
}
