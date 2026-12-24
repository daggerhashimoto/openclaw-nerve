/**
 * What somebody types on the Memory page and has not saved: the line that is open, and a new memory. One
 * of each per agent. It is kept in this browser, so it is there again after another agent, tab or chat,
 * and after a reload.
 *
 * A line is kept by what it says and where, never by its number, so its box finds it again in a file that
 * has changed since. Sections opened as text have drafts of their own (`workspace/editor/textDrafts.ts`).
 */

import { useCallback, useSyncExternalStore } from 'react';
import { clearPersistedDraft, readPersistedDraft, writePersistedDraft } from '@/features/workspace/persistedDrafts';
import type { NotesFileName } from './notesApi';
import type { LineAddress, SectionAddress } from './notesEdit';

/** The place a box stands in. The object stays the same while only the text changes. */
export type OpenPlace = { file: NotesFileName } & (
  | { kind: 'line'; line: LineAddress }
  | { kind: 'new'; section: SectionAddress }
);

export interface OpenLine {
  place: OpenPlace;
  text: string;
}

export interface NewMemory {
  text: string;
  /** The section it goes under, or null for a new one. */
  under: SectionAddress | null;
  /** The name of the new one. */
  name: string;
  /** The form shows. Another line that is opened puts it away, and what was typed waits. */
  shown: boolean;
}

function drafts<T extends object>(kind: string, reads: (stored: Partial<T>) => boolean) {
  const known = new Map<string, T | null>();
  const listeners = new Set<() => void>();
  const of = (agentId: string): T | null => {
    let draft = known.get(agentId);
    if (draft === undefined) {
      const stored = readPersistedDraft<Partial<T>>(kind, agentId);
      draft = stored && typeof stored === 'object' && reads(stored) ? stored as T : null;
      known.set(agentId, draft);
    }
    return draft;
  };
  return {
    of,
    set(agentId: string, draft: T | null): void {
      known.set(agentId, draft);
      if (draft) writePersistedDraft(kind, agentId, draft);
      else clearPersistedDraft(kind, agentId);
      for (const listener of listeners) listener();
    },
    watch(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Read what is stored again (tests). */
    reset(): void {
      known.clear();
      for (const listener of listeners) listener();
    },
  };
}

export const openLines = drafts<OpenLine>('memory-line', ({ place, text }) => typeof text === 'string' && (place?.kind === 'line' || place?.kind === 'new'));
export const newMemories = drafts<NewMemory>('memory-new', ({ text, name }) => typeof text === 'string' && typeof name === 'string');

/** Where the open box stands. It does not change with every key. */
export function useOpenPlace(agentId: string): OpenPlace | null {
  const read = useCallback(() => openLines.of(agentId)?.place ?? null, [agentId]);
  return useSyncExternalStore(openLines.watch, read);
}

export function useOpenText(agentId: string): string {
  const read = useCallback(() => openLines.of(agentId)?.text ?? '', [agentId]);
  return useSyncExternalStore(openLines.watch, read);
}

export function useNewMemory(agentId: string): NewMemory | null {
  const read = useCallback(() => newMemories.of(agentId), [agentId]);
  return useSyncExternalStore(newMemories.watch, read);
}
