import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { LengthNote } from './LengthNote';
import { NoteField } from './NoteField';
import { NoteChatActions, type NoteChatActionsProps } from './NoteChatActions';
import { editConflicts, notesStore } from './notesStore';
import { noteTime, type PadRow } from './padRows';
import { NOTE_TEXT_MAX, type Note, type NoteEdit } from './types';

/** Notes longer than this are cut in the list until the operator asks for the rest. */
const LONG_NOTE_LINES = 8;
const LONG_NOTE_CHARS = 480;

interface NoteRowProps extends NoteChatActionsProps {
  row: PadRow;
  edit?: NoteEdit;
  busy: boolean;
  problem?: string;
}

export function NoteRow({ row, edit, busy, problem, ...chat }: NoteRowProps) {
  return (
    <li data-note-row={row.id} className="scratchpad-row">
      {edit ? <EditNote id={row.id} note={row.note} edit={edit} busy={busy} />
        : row.note ? <ReadNote note={row.note} busy={busy} {...chat} />
        : row.unsent ? <UnsentNote unsent={row.unsent} />
        : null}
      {problem && <p role="alert" className="type-small pt-[0.2667rem] text-red-text">{problem}</p>}
    </li>
  );
}

function NoteText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const long = text.length > LONG_NOTE_CHARS || text.split('\n').length > LONG_NOTE_LINES;
  return (
    <>
      <p className={`type-text whitespace-pre-wrap break-words leading-[1.4667rem] ${long && !whole ? 'line-clamp-[8]' : ''}`}>
        {text}
      </p>
      {long && (
        <p className="type-small">
          <WordButton aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? 'Show less' : 'Show all'}</WordButton>
        </p>
      )}
    </>
  );
}

function ReadNote({ note, busy, ...chat }: { note: Note; busy: boolean } & NoteChatActionsProps) {
  const [deleteVersion, setDeleteVersion] = useState<number | null>(null);
  const archived = note.archivedAt !== null;
  const confirmDelete = async () => {
    if (deleteVersion === null) return;
    await notesStore.remove(note.id, deleteVersion);
    setDeleteVersion(null);
  };
  return (
    <>
      <NoteText text={note.text} />
      {!archived && note.text.trim() && <NoteChatActions noteId={note.id} {...chat} />}
      <div className="scratchpad-row-foot">
        <span className="scratchpad-row-meta type-small">
          <time dateTime={new Date(note.createdAt).toISOString()} className="type-mono">{noteTime(note.createdAt)}</time>
          {note.pinned && ', pinned'}
        </span>
        {deleteVersion !== null ? (
          <ConfirmDelete busy={busy} onDelete={() => void confirmDelete()} onKeep={() => setDeleteVersion(null)} />
        ) : (
          <div className="scratchpad-row-actions type-small">
            {archived ? (
              <>
                <WordButton onClick={() => setDeleteVersion(note.version)}>Delete</WordButton>
                <Button size="small" onClick={() => void notesStore.setArchived(note.id, false)}>
                  Restore
                </Button>
              </>
            ) : (
              <>
                <WordButton onClick={() => void notesStore.setPinned(note.id, !note.pinned)}>
                  {note.pinned ? 'Unpin' : 'Pin'}
                </WordButton>
                <WordButton onClick={() => void notesStore.setArchived(note.id, true)}>Archive</WordButton>
                <Button size="small" onClick={() => notesStore.startEdit(note.id)}>
                  Edit
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function ConfirmDelete({ busy, onDelete, onKeep }: { busy: boolean; onDelete: () => void; onKeep: () => void }) {
  return (
    <div role="group" aria-label="Delete this note for good?" className="type-small ml-auto flex items-center gap-[0.8rem]">
      <span className="text-foreground">Delete it for good?</span>
      <WordButton autoFocus disabled={busy} onClick={onKeep}>Keep</WordButton>
      <Button variant="danger" size="small" disabled={busy} onClick={onDelete}>Delete</Button>
    </div>
  );
}

function UnsentNote({ unsent }: { unsent: NonNullable<PadRow['unsent']> }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <NoteText text={unsent.text} />
      <div className="scratchpad-row-foot">
        <span className="scratchpad-row-meta type-small">
          <time dateTime={new Date(unsent.createdAt).toISOString()} className="type-mono">{noteTime(unsent.createdAt)}</time>
          {unsent.refused ? ', Nerve did not accept this note' : unsent.waiting ? ', not sent yet' : ''}
        </span>
        {unsent.refused && (confirming ? (
          <ConfirmDelete busy={false} onDelete={() => void notesStore.remove(unsent.id)} onKeep={() => setConfirming(false)} />
        ) : (
          <div className="scratchpad-row-actions type-small">
            <WordButton onClick={() => setConfirming(true)}>Delete</WordButton>
            <Button size="small" onClick={() => void notesStore.resend(unsent.id)}>Try again</Button>
          </div>
        ))}
      </div>
    </>
  );
}

function EditNote({ id, note, edit, busy }: { id: string; note?: Note; edit: NoteEdit; busy: boolean }) {
  const [deleteVersion, setDeleteVersion] = useState<number | null>(null);
  // An edit brought back by a reload waits for the operator; one just begun takes the caret.
  const [autoFocus] = useState(edit.text === edit.baseText);
  const length = edit.text.trim().length;
  const newer = note && editConflicts(edit, note) ? note : null;
  const settled = note && !newer;
  const canSave = length > 0 && length <= NOTE_TEXT_MAX && !busy;
  const activeDeleteVersion = settled && deleteVersion === note.version ? deleteVersion : null;

  const confirmDelete = async () => {
    if (activeDeleteVersion === null) return;
    await notesStore.remove(id, activeDeleteVersion);
    setDeleteVersion(null);
  };

  return (
    <NoteField
      value={edit.text}
      onChange={(text) => notesStore.changeEdit(id, text)}
      onEnter={() => { if (settled && canSave) void notesStore.saveEdit(id); }}
      label="Edit note"
      readOnly={busy}
      autoFocus={autoFocus}
      textClassName="max-h-[50dvh]"
    >
      <LengthNote length={length} />
      {!settled && (
        <div role="alert" className="type-text px-(--note-side) pb-[0.5333rem]">
          <p>{newer ? 'This note was changed on another device to:' : 'This note was deleted on another device.'}</p>
          {newer && (
            <p className="mt-[0.2667rem] max-h-[12rem] overflow-y-auto whitespace-pre-wrap break-words border-l border-edge pl-[0.6667rem] text-muted-foreground [scrollbar-gutter:auto]!">{newer.text}</p>
          )}
        </div>
      )}
      <div className="note-foot">
        {activeDeleteVersion !== null ? (
          <ConfirmDelete busy={busy} onDelete={() => void confirmDelete()} onKeep={() => setDeleteVersion(null)} />
        ) : settled ? (
          <>
            <Button variant="main" size="row" keycap="↵" disabled={!canSave} onClick={() => void notesStore.saveEdit(id)}>Save</Button>
            <Button variant="quiet" size="row" onClick={() => notesStore.dropEdit(id)}>Cancel</Button>
            <Button variant="quiet" size="row" className="ml-auto" onClick={() => setDeleteVersion(note.version)}><Trash2 aria-hidden="true" />Delete</Button>
          </>
        ) : (
          <>
            <Button variant="main" size="row" disabled={!canSave} onClick={() => void notesStore.saveEditAsNew(id)}>
              {newer ? 'Keep both' : 'Save as a new note'}
            </Button>
            {newer && <Button size="row" disabled={!canSave} onClick={() => void notesStore.saveEditOverNewer(id)}>Replace it with mine</Button>}
            <Button variant="quiet" size="row" disabled={busy} onClick={() => notesStore.dropEdit(id)}>Discard mine</Button>
          </>
        )}
      </div>
    </NoteField>
  );
}
