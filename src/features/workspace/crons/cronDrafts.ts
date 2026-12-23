/**
 * What was typed into a cron form and not saved yet, one draft per form. It outlives the form: another
 * tab, another chat, the panel of a phone that closes, and a reload of this window. Only Cancel and a
 * save drop it.
 */
import { useSyncExternalStore } from 'react';
import type { CronDraft } from './cronDraft';

const KEY = 'nerve-cron-draft:';

const drafts = new Map<string, CronDraft | null>();
const listeners = new Set<() => void>();

export function draftFor(form: string): CronDraft | null {
  const known = drafts.get(form);
  if (known !== undefined) return known;
  let stored: CronDraft | null = null;
  try {
    const raw = JSON.parse(sessionStorage.getItem(KEY + form) ?? 'null') as CronDraft | null;
    // One that an older version of the page wrote may lack a field
    stored = raw && Array.isArray(raw.days) && typeof raw.message === 'string' && typeof raw.timeout === 'string' ? raw : null;
  } catch {
    /* ignore storage errors */
  }
  drafts.set(form, stored);
  return stored;
}

export function keepDraft(form: string, draft: CronDraft | null): void {
  drafts.set(form, draft);
  try {
    if (draft === null) sessionStorage.removeItem(KEY + form);
    else sessionStorage.setItem(KEY + form, JSON.stringify(draft));
  } catch {
    /* ignore storage errors */
  }
  for (const listener of listeners) listener();
}

function watch(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useKeptDraft(form: string): CronDraft | null {
  return useSyncExternalStore(watch, () => draftFor(form), () => null);
}

const saving = new Set<string>();

/** While a form is on its way to the gateway it takes no other word and no second press, also when it was left meanwhile. */
export function setSaving(form: string, on: boolean): void {
  if (on) saving.add(form);
  else saving.delete(form);
  for (const listener of listeners) listener();
}

export function useSaving(form: string): boolean {
  return useSyncExternalStore(watch, () => saving.has(form), () => false);
}

/** Read what is stored again (tests). */
export function resetDrafts(): void {
  drafts.clear();
  saving.clear();
  for (const listener of listeners) listener();
}
