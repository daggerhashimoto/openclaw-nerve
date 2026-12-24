/**
 * Text somebody typed and has not saved, one per agent and thing (a file, a section of the notes).
 *
 * It is held here for this window and stored beside it, so it is still there after another file, tab,
 * chat or agent, and after a reload. Everything that shows unsaved text reads it from here: the editor,
 * the line on a file's page, and the words in a list.
 */

import { clearPersistedDraft, readPersistedDraft, writePersistedDraft } from '../persistedDrafts';

export interface TextDraft {
  text: string;
  /** The text it was made from. A draft from a Nerve that did not store it has none. */
  base?: string;
}

const drafts = new Map<string, TextDraft | null>();
/** Drafts somebody worked on in this window. Leaving the page asks first while there are any. */
const open = new Set<string>();
const listeners = new Set<() => void>();

const keyOf = (kind: string, agentId: string) => JSON.stringify([kind, agentId]);

function readStored(kind: string, agentId: string): TextDraft | null {
  const stored = readPersistedDraft<Partial<TextDraft> | string>(kind, agentId);
  if (typeof stored === 'string') return { text: stored };
  if (typeof stored?.text !== 'string') return null;
  return typeof stored.base === 'string' ? { text: stored.text, base: stored.base } : { text: stored.text };
}

const same = (a: TextDraft | null, b: TextDraft | null) => a?.text === b?.text && a?.base === b?.base;

function askBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
}

function setOpen(key: string, isOpen: boolean) {
  if (open.has(key) === isOpen) return;
  if (isOpen) open.add(key);
  else open.delete(key);
  if (open.size > 0) window.addEventListener('beforeunload', askBeforeLeaving);
  else window.removeEventListener('beforeunload', askBeforeLeaving);
}

/** The unsaved text, or null. The same object until it changes. */
export function textDraftOf(kind: string, agentId: string): TextDraft | null {
  const key = keyOf(kind, agentId);
  let draft = drafts.get(key);
  if (draft === undefined) {
    draft = readStored(kind, agentId);
    drafts.set(key, draft);
  }
  return draft;
}

/** Keeps unsaved text, or lets it go with null. */
export function setTextDraft(kind: string, agentId: string, draft: TextDraft | null): void {
  const before = textDraftOf(kind, agentId);
  if (same(before, draft)) return;
  const key = keyOf(kind, agentId);
  drafts.set(key, draft);
  setOpen(key, draft !== null);
  if (draft) writePersistedDraft(kind, agentId, draft);
  // What another window has typed since is not this one's to delete
  else if (same(readStored(kind, agentId), before)) clearPersistedDraft(kind, agentId);
  for (const listener of listeners) listener();
}

/** Somebody has this unsaved text in front of them, so leaving the page asks first. */
export function openTextDraft(kind: string, agentId: string): void {
  if (textDraftOf(kind, agentId)) setOpen(keyOf(kind, agentId), true);
}

export function watchTextDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Read what is stored again (tests). */
export function resetTextDrafts(): void {
  drafts.clear();
  for (const key of [...open]) setOpen(key, false);
  for (const listener of listeners) listener();
}
