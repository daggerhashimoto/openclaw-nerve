import { appendComposerContext } from '@/features/chat/composerDrafts';
import type { PadState } from './notesStore';
import type { Note } from './types';

export function readableNote(state: PadState, id: string): Note | undefined {
  if (state.status !== 'ready' || state.edits[id] || state.busy[id]) return;
  return state.notes.find((note) => note.id === id && note.archivedAt === null && note.text.trim());
}

export function stageNoteInChat(room: string, text: string, waitingForAnswer: boolean) {
  if (!room) throw new Error('Open a chat before attaching a note.');
  if (!text.trim()) throw new Error('This note has no text to attach.');
  if (waitingForAnswer) throw new Error('This chat is waiting for an answer. Finish it before adding the note.');

  let length = 3;
  for (const run of text.matchAll(/~+/g)) length = Math.max(length, run[0].length + 1);
  const fence = '~'.repeat(length);
  appendComposerContext(room, `Note context:\n\n${fence}\n${text}\n${fence}`);
}
