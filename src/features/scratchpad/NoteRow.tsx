import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { LengthNote } from './LengthNote';
import { NoteField } from './NoteField';
import { editConflicts, notesStore } from './notesStore';
import { noteTime, type PadRow } from './padRows';
import { NOTE_TEXT_MAX, type Note, type NoteEdit } from './types';

/** Notes longer than this are cut in the list until the operator asks for the rest. */
const LONG_NOTE_LINES = 8;
const LONG_NOTE_CHARS = 480;

interface NoteRowProps {
  row: PadRow;
  edit?: NoteEdit;
  busy: boolean;
  problem?: string;
}

export function NoteRow({ row, edit, busy, problem }: NoteRowProps) {
  return (
    <li data-note-row={row.id} className="scratchpad-row">
      {edit ? <EditNote id={row.id} note={row.note} edit={edit} busy={busy} />
        : row.note ? <ReadNote note={row.note} busy={busy} />
        : row.unsent ? <UnsentNote unsent={row.unsent} />
        : null}
      {problem && <p role="alert" className="pt-1 text-[0.8rem] text-destructive">{problem}</p>}
    </li>
  );
}

function NoteText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const long = text.length > LONG_NOTE_CHARS || text.split('\n').length > LONG_NOTE_LINES;
  return (
    <>
      <p className={`whitespace-pre-wrap break-words text-[0.933rem] leading-normal text-foreground ${long && !whole ? 'line-clamp-[8]' : ''}`}>
        {text}
      </p>
      {long && (
        <button type="button" className="scratchpad-text-action" aria-expanded={whole} onClick={() => setWhole(!whole)}>
          {whole ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}

function ReadNote({ note, busy }: { note: Note; busy: boolean }) {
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
      <div className="scratchpad-row-foot">
        <span className="scratchpad-row-meta">
          <time dateTime={new Date(note.createdAt).toISOString()} className="font-mono tabular">{noteTime(note.createdAt)}</time>
          {note.pinned && ' · Pinned'}
        </span>
        {deleteVersion !== null ? (
          <ConfirmDelete busy={busy} onDelete={() => void confirmDelete()} onKeep={() => setDeleteVersion(null)} />
        ) : (
          <div className="scratchpad-row-actions">
            {archived ? (
              <>
                <button type="button" className="scratchpad-text-action" onClick={() => setDeleteVersion(note.version)}>Delete</button>
                <Button variant="outline" size="small" className="max-sm:h-[44px] max-sm:px-3.5" onClick={() => void notesStore.setArchived(note.id, false)}>
                  Restore
                </Button>
              </>
            ) : (
              <>
                <button type="button" className="scratchpad-text-action" onClick={() => void notesStore.setPinned(note.id, !note.pinned)}>
                  {note.pinned ? 'Unpin' : 'Pin'}
                </button>
                <button type="button" className="scratchpad-text-action" onClick={() => void notesStore.setArchived(note.id, true)}>Archive</button>
                <Button variant="outline" size="small" className="max-sm:h-[44px] max-sm:px-3.5" onClick={() => notesStore.startEdit(note.id)}>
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
    <div role="group" aria-label="Delete this note for good?" className="ml-auto flex items-center gap-2">
      <span className="text-[0.8rem] text-foreground">Delete for good?</span>
      <button type="button" autoFocus disabled={busy} className="scratchpad-text-action" onClick={onKeep}>Keep</button>
      <Button variant="danger" size="small" className="max-sm:h-[44px] max-sm:px-3.5" disabled={busy} onClick={onDelete}>Delete</Button>
    </div>
  );
}

function UnsentNote({ unsent }: { unsent: NonNullable<PadRow['unsent']> }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <NoteText text={unsent.text} />
      <div className="scratchpad-row-foot">
        <span className="scratchpad-row-meta">
          <time dateTime={new Date(unsent.createdAt).toISOString()} className="font-mono tabular">{noteTime(unsent.createdAt)}</time>
          {unsent.refused ? ' · Nerve did not accept this note' : unsent.waiting ? ' · Waiting to sync' : ''}
        </span>
        {unsent.refused && (confirming ? (
          <ConfirmDelete busy={false} onDelete={() => void notesStore.remove(unsent.id)} onKeep={() => setConfirming(false)} />
        ) : (
          <div className="scratchpad-row-actions">
            <button type="button" className="scratchpad-text-action" onClick={() => setConfirming(true)}>Delete</button>
            <Button variant="outline" size="small" className="max-sm:h-[44px] max-sm:px-3.5" onClick={() => void notesStore.resend(unsent.id)}>Try again</Button>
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
      textClassName="max-h-[50dvh] text-[0.933rem] leading-normal"
    >
      <LengthNote length={length} />
      {!settled && (
        <div role="alert" className="px-3 pb-2 text-[0.867rem] text-foreground">
          <p>{newer ? 'This note was changed on another device to:' : 'This note was deleted on another device.'}</p>
          {newer && (
            <p className="mt-1 max-h-[12rem] overflow-y-auto scratchpad-scroll whitespace-pre-wrap break-words border-l border-pane-edge pl-2 text-muted-foreground">{newer.text}</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 px-2 pb-2">
        {activeDeleteVersion !== null ? (
          <ConfirmDelete busy={busy} onDelete={() => void confirmDelete()} onKeep={() => setDeleteVersion(null)} />
        ) : settled ? (
          <>
            <button type="button" className="scratchpad-text-action mr-auto" onClick={() => setDeleteVersion(note.version)}>Delete</button>
            <button type="button" className="scratchpad-text-action" onClick={() => notesStore.dropEdit(id)}>Cancel</button>
            <Button variant="outline" size="small" className="max-sm:h-[44px] max-sm:px-3.5" disabled={!canSave} onClick={() => void notesStore.saveEdit(id)}>
              Save
            </Button>
          </>
        ) : (
          <>
            <button type="button" className="scratchpad-text-action" disabled={busy} onClick={() => notesStore.dropEdit(id)}>Discard mine</button>
            {newer && (
              <button type="button" className="scratchpad-text-action" disabled={!canSave} onClick={() => void notesStore.saveEditOverNewer(id)}>
                Replace it with mine
              </button>
            )}
            <Button variant="outline" size="small" className="max-sm:h-[44px] max-sm:px-3.5" disabled={!canSave} onClick={() => void notesStore.saveEditAsNew(id)}>
              {newer ? 'Keep both' : 'Save as a new note'}
            </Button>
          </>
        )}
      </div>
    </NoteField>
  );
}
