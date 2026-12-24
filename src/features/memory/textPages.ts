/** A section of MEMORY.md, or a whole file of notes, opened as text: which one it is, as the name of a page. */

import type { NotesFileName } from './notesApi';
import type { SectionAddress } from './notesEdit';
import type { NotesSection } from './notesFile';

export interface TextPage {
  agentId: string;
  file: NotesFileName;
  /** Null for the whole file. */
  section: SectionAddress | null;
}

const PREFIX = 'text:';

export function textPageId({ agentId, file, section }: TextPage): string {
  return PREFIX + JSON.stringify(section ? [agentId, file, section.title, section.occurrence] : [agentId, file]);
}

/** Null for another page, and for a name that cannot be read. */
export function readTextPage(id: string | null): TextPage | null {
  if (!id?.startsWith(PREFIX)) return null;
  try {
    const [agentId, file, title, occurrence] = JSON.parse(id.slice(PREFIX.length)) as unknown[];
    if (typeof agentId !== 'string' || !(file === null || typeof file === 'string')) return null;
    if (occurrence === undefined) return file === null ? null : { agentId, file, section: null };
    if (!(title === null || typeof title === 'string') || typeof occurrence !== 'number') return null;
    return { agentId, file, section: { title, occurrence } };
  } catch {
    return null;
  }
}

/** Under which name what is typed there is kept. */
export function textDraftKind({ file, section }: TextPage): string {
  return `memory-text:${encodeURIComponent(JSON.stringify([file, section?.title ?? null, section?.occurrence ?? null]))}`;
}

/** Where a page leads when it is opened from a line: the page, and the place in its text. */
export function textPlace(agentId: string, file: NotesFileName, section: NotesSection, at: number): { id: string; startAt: number } {
  if (file !== null) return { id: textPageId({ agentId, file, section: null }), startAt: at };
  return { id: textPageId({ agentId, file, section: { title: section.title, occurrence: section.occurrence } }), startAt: at - section.start };
}
