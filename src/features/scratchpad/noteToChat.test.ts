import { afterEach, describe, expect, it } from 'vitest';
import { clearComposerDrafts, composerDraftFor } from '@/features/chat/composerDrafts';
import { makeNote } from '@/test/scratchpad-server';
import { createNotesStore } from './notesStore';
import { readableNote, stageNoteInChat } from './noteToChat';

const current = 'agent:main:thread-fixture';
const recipient = 'agent:atlas:main';

afterEach(() => clearComposerDrafts());

describe('staging notes in the chat composer', () => {
  it('keeps both the original draft and the full multiline note', () => {
    const draft = composerDraftFor(current);
    const file = new File(['fixture'], 'existing.txt');
    draft.update({ text: '  existing draft  ', stagedAttachments: [{ id: 'file', file, origin: 'upload', mode: 'inline' }] });
    stageNoteInChat(current, '  **Title**\n~~~~\n  detail  \n', false);
    expect(draft.read().text).toBe('  existing draft  \n\nNote context:\n\n~~~~~\n  **Title**\n~~~~\n  detail  \n\n~~~~~');
    expect(draft.read().stagedAttachments[0].file).toBe(file);
  });

  it('stages the note only in the chosen recipient’s room', () => {
    composerDraftFor(current).update({ text: 'Keep me here' });
    composerDraftFor(recipient).update({ text: 'A different draft' });
    stageNoteInChat(recipient, 'For Atlas', false);
    expect(composerDraftFor(current).read().text).toBe('Keep me here');
    expect(composerDraftFor(recipient).read().text).toBe('A different draft\n\nNote context:\n\n~~~\nFor Atlas\n~~~');
  });

  it('keeps an existing draft unchanged if there is no note to stage or the room needs an answer', () => {
    const draft = composerDraftFor(current);
    draft.update({ text: 'Keep me here' });
    expect(() => stageNoteInChat(current, '  \n', false)).toThrow('no text');
    expect(() => stageNoteInChat(current, 'A note', true)).toThrow('waiting for an answer');
    expect(draft.read().text).toBe('Keep me here');
  });

  it('does not expose missing, archived or unread notes', () => {
    const store = createNotesStore();
    const note = makeNote({ text: 'A note' });
    const archived = makeNote({ text: 'Archived', archivedAt: 1 });
    const state = { ...store.getState(), status: 'ready' as const, notes: [note, archived] };
    expect(readableNote(state, note.id)).toEqual(note);
    expect(readableNote(state, 'missing')).toBeUndefined();
    expect(readableNote(state, archived.id)).toBeUndefined();
    expect(readableNote({ ...state, status: 'unreadable' }, note.id)).toBeUndefined();
  });
});
