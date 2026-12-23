/** A section of MEMORY.md, or the notes of a day, as plain Markdown in the editor that Config uses. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { ToolButton } from '@/components/ui/ToolButton';
import { EditorPage, placeIn, useTextEdit, type WriteResult } from '@/features/workspace/editor';
import { loadReason, useChanges, usePanel } from '@/features/workspace/panel';
import { countOf } from '@/lib/text/lists';
import { dateOfNotes } from './dailyNotes';
import { dayWords } from './dayStrip';
import { planChange, planUndo, sectionSource, type NotesChange, type SectionAddress } from './notesEdit';
import { isNote, parseNotes, SAVED, type NotesFile, type NotesSection } from './notesFile';
import { textDraftKind, type TextPage } from './textPages';
import type { Memories } from './useMemories';

interface NotesEditorProps {
  page: TextPage;
  /** The agent's name, where it is not the one whose chat is open. */
  whose?: string;
  memories: Memories;
  /** Where in the text somebody pressed. */
  startAt?: number;
  now: number;
  onBack: () => void;
  /** The heading was changed, so the section goes by another name now. */
  onRenamed: (page: TextPage) => void;
}

const sectionOf = (notes: NotesFile, { title, occurrence }: SectionAddress): NotesSection | undefined => (
  notes.sections.find((section) => section.title === title && section.occurrence === occurrence)
);

export function NotesEditor({ page, whose, memories, startAt, now: time, onBack, onRenamed }: NotesEditorProps) {
  const { tell } = usePanel();
  const changes = useChanges();
  const { file, section } = page;
  const { notes, read, save, from, changedAt } = memories;
  const day = file === null ? undefined : notes?.days.find((entry) => entry.file === file);
  const text = file === null ? notes?.memory ?? null : day?.content ?? null;
  const parsed = useMemo(() => (text === null ? null : parseNotes(text)), [text]);
  const part = section && parsed ? sectionOf(parsed, section) : undefined;

  // The day may be older than what was read so far
  const date = file === null ? null : dateOfNotes(file);
  const earlier = notes !== null && !day && date !== null && notes.older && (from === null || date < from);
  useEffect(() => {
    if (earlier && date) void read(date);
  }, [date, earlier, read]);

  const known = notes !== null && !earlier;
  const there = section ? (part && parsed ? sectionSource(parsed, part) : null) : text;
  const gone = known && there === null;
  const onRenamedNow = useRef(onRenamed);
  useEffect(() => { onRenamedNow.current = onRenamed; });

  const changeTo = useCallback((opened: string, typed: string): NotesChange => (
    section ? { kind: 'section', section, opened, text: typed } : { kind: 'file', opened, text: typed }
  ), [section]);

  const edit = useTextEdit({
    kind: textDraftKind(page),
    agentId: page.agentId,
    now: !known ? null : there ?? '',
    write: async (typed, madeFrom, onWritten): Promise<WriteResult> => {
      const write = await save(file, (current) => planChange(current, changeTo(madeFrom, typed)), (done) => {
        const saved = done.result === 'saved' ? done : null;
        if (!section || !saved) {
          onWritten(section ? typed : saved?.now.text ?? typed);
          return;
        }
        const after = parseNotes(saved.now.text);
        const { back } = saved.undo;
        const address = back.kind === 'section' ? back.section : section;
        const left = sectionOf(after, address);
        onWritten(left ? sectionSource(after, left) : '');
        if (left && (address.title !== section.title || address.occurrence !== section.occurrence)) onRenamedNow.current({ ...page, section: address });
      });
      if (write.result === 'failed') return { result: 'failed', reason: loadReason(write.reason) };
      return { result: write.result === 'changed' ? 'changed' : 'saved' };
    },
  });

  // Where somebody pressed is somewhere else in a text that was typed in since
  const [cursor] = useState(() => (startAt === undefined || there === null || edit.text === null ? startAt : placeIn(there, edit.text, startAt)));

  // Nothing there and nothing typed: there is nothing to edit
  const nothing = gone && !edit.dirty;
  useEffect(() => {
    if (nothing) onBack();
  }, [nothing, onBack]);

  const [asking, setAsking] = useState(false);
  const name = section ? section.title ?? SAVED : date ? dayWords(date, time).full : `${file}.md`;
  const lines = part ? part.lines.filter(isNote).length : 0;
  const what = section ? `${name} and its ${countOf(lines, 'line')}` : date ? `the notes of ${name}` : name;

  const remove = async () => {
    setAsking(false);
    const write = await save(file, (current) => planChange(current, changeTo(there ?? '', '')));
    if (write.result === 'failed' || write.result === 'changed') {
      tell({ text: `Not deleted. ${write.result === 'failed' ? loadReason(write.reason) : 'It changed in the meantime.'}` });
      return;
    }
    onBack();
    if (write.result !== 'saved') return;
    const { undo } = write;
    tell({
      text: section ? `${name} deleted.` : 'Notes deleted.',
      undo: () => void save(file, (current) => planUndo(current, undo)).then((back) => {
        if (back.result === 'failed') tell({ text: `Not put back. ${loadReason(back.reason)}` });
        else if (back.result === 'changed') tell({ text: 'Not put back. The file changed in the meantime.' });
      }),
    });
  };

  return (
    <EditorPage
      edit={edit}
      back="Memory"
      onBack={onBack}
      label={`Text of ${name}`}
      whose={whose}
      place={file === null ? `MEMORY.md, ${name}` : `memory/${file}.md`}
      startAt={cursor}
      what={section ? 'section' : 'file'}
      changed={{ at: changedAt.get(file) ?? null }}
      gone={gone}
      tools={(
        <Popover open={asking} onOpenChange={setAsking}>
          <PopoverTrigger><ToolButton icon={Trash2} label="Delete all of it" {...changes} /></PopoverTrigger>
          <PopoverContent align="end" className="memory-ask" aria-label={`Delete ${what}?`}>
            <p className="type-text text-heading">Delete {what}?</p>
            <div className="memory-ask-bar">
              <Button size="row" onClick={() => setAsking(false)}>Keep it</Button>
              <Button size="row" variant="danger" {...changes} onClick={() => void remove()}>Delete</Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
    />
  );
}
