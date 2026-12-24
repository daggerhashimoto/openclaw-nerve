/** Goes to a memory that was picked in the command palette, and says so when it is not there any more. */

import { useEffect, useRef } from 'react';
import { usePanel } from '@/features/workspace/panel';
import { dateOfNotes } from './dailyNotes';
import type { NotesFileName } from './notesApi';
import { parseNotes, plainTitle, type NotesFile, type NotesSection } from './notesFile';
import { lineOfMemory } from './notesSearch';
import { lineKey, placeOfLine, sectionKey } from './notesView';
import type { Goal } from './useLineChanges';
import type { Memories } from './useMemories';

interface PickedMemoryOptions {
  agentId: string;
  memories: Memories;
  /** Shows the notes of this agent, with nothing in front of them. */
  onShow: (agentId: string) => void;
  onDay: (date: string) => void;
  light: (key: string) => void;
  goTo: (goal: Goal) => void;
}

function find(source: NotesFile, file: NotesFileName, type: string, text: string): { section: NotesSection; key: string | null } | null {
  const keyOf = (section: NotesSection, line: NotesSection['lines'][number]) => {
    const place = placeOfLine(file, source, section, line);
    return place.kind === 'line' ? lineKey(file, place.line) : null;
  };
  if (type === 'item') {
    const found = lineOfMemory(source, text);
    return found && { section: found.section, key: keyOf(found.section, found.line) };
  }
  const named = source.sections.find(({ title }) => title !== null && plainTitle(title) === plainTitle(text));
  // A day without entries is listed as one, under its own title or the name of its file
  const section = named ?? (file !== null && source.sections[0].title === null ? source.sections[0] : undefined);
  const first = section?.lines.find((line) => line.own !== null);
  return section ? { section, key: first ? keyOf(section, first) : null } : null;
}

export function usePickedMemory({ agentId, memories, onShow, onDay, light, goTo }: PickedMemoryOptions): void {
  const { active, request, tell } = usePanel();
  const { notes, from, read } = memories;
  const handled = useRef<number>(undefined);
  useEffect(() => {
    const wanted = request?.memory;
    if (!wanted || !active || handled.current === request.nonce) return;
    if (agentId !== wanted.agent) {
      onShow(wanted.agent);
      return;
    }
    if (!notes) return;
    const { type, text, date: file = null } = wanted.item;
    const date = file === null ? null : dateOfNotes(file);
    if (date !== null && notes.older && (from === null || date < from)) {
      // It stands in a day that was not read yet
      void read(date);
      return;
    }
    handled.current = request.nonce;
    onShow(agentId);
    const content = file === null ? notes.memory : notes.days.find((day) => day.file === file)?.content;
    const found = content == null ? null : find(parseNotes(content), file, type, text);
    if (!found) {
      tell({ text: 'This memory has changed or is no longer available.' });
      return;
    }
    if (date) onDay(date);
    if (found.key) light(found.key);
    goTo({ key: found.key, part: file === null ? sectionKey(null, found.section) : `file:${file}`, scroll: 'center', focus: true });
  }, [active, agentId, from, goTo, light, notes, onDay, onShow, read, request, tell]);
}
