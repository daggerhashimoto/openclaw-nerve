/**
 * One line of the notes, as it is read. The whole line is one button: a press opens it in its place, and
 * a table, code or a quote opens as text at that place. Links inside a line stay links.
 */

import { lazy, memo, Suspense, useRef } from 'react';
import { Pencil } from 'lucide-react';
import { useChanges } from '@/features/workspace/panel';
import { loadNotesMarkdown } from './loadNotesMarkdown';
import { Marked } from './Marked';
import { asOneLine, isPlain } from './noteText';
import type { NotesLine } from './notesFile';

const NotesMarkdown = lazy(loadNotesMarkdown);

const AS_TEXT: Partial<Record<NotesLine['kind'], string>> = { table: 'Edit the table as text', code: 'Edit the code as text', quote: 'Edit the quote as text' };

interface NoteLineProps {
  id: string;
  kind: NotesLine['kind'];
  /** Its own words, or the source of a block. */
  text: string;
  nested: string;
  /** It has words of its own that a box can hold. Otherwise it opens as text. */
  inPlace: boolean;
  /** Its end is not here, so it can only be read. */
  locked: boolean;
  /** It was just written, or somebody looks for it. */
  fresh: boolean;
  words: readonly string[];
  onOpen: (id: string) => void;
  onOpenPath?: (path: string) => void;
}

/** What is indented under a line. */
export function NestedNotes({ text, words, onOpenPath }: { text: string; words: readonly string[]; onOpenPath?: (path: string) => void }) {
  return (
    <div className="memory-nested memory-markdown">
      <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}>
        <NotesMarkdown content={text} words={words} onOpenPath={onOpenPath} />
      </Suspense>
    </div>
  );
}

function NoteLineInner({ id, kind, text, nested, inPlace, locked, fresh, words, onOpen, onOpenPath }: NoteLineProps) {
  const changes = useChanges();
  const button = useRef<HTMLButtonElement>(null);
  const simple = nested === '' && inPlace && isPlain(text);
  const Words = kind === 'heading' ? 'h4' : 'div';
  const pencil = <Pencil className="memory-pencil" aria-hidden="true" />;
  let line;
  if (simple) {
    line = locked ? <Words className="memory-words"><Marked text={text} words={words} /></Words> : (
      <>
        <Words>
          <button type="button" className="memory-words focus-inside" {...changes} onClick={() => onOpen(id)}>
            <span className="sr-only">Edit: </span>
            <Marked text={text} words={words} />
          </button>
        </Words>
        {pencil}
      </>
    );
  } else {
    const shown = (
      <>
        {inPlace ? (
          <Words className="memory-markdown">
            <Suspense fallback={text}><NotesMarkdown inline content={asOneLine(text)} words={words} onOpenPath={onOpenPath} /></Suspense>
          </Words>
        ) : (
          <div className="memory-markdown" data-block={kind}>
            <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}><NotesMarkdown content={text} words={words} onOpenPath={onOpenPath} /></Suspense>
          </div>
        )}
        {nested !== '' && <NestedNotes text={nested} words={words} onOpenPath={onOpenPath} />}
      </>
    );
    line = locked ? <div className="memory-words">{shown}</div> : (
      <>
        {/* The button lies under the words, so a link among them can be pressed and a wide table moved */}
        <button
          ref={button}
          type="button"
          className="memory-under focus-inside"
          aria-label={inPlace ? `Edit: ${text}` : AS_TEXT[kind] ?? 'Edit this as text'}
          {...changes}
          onClick={() => onOpen(id)}
        />
        <div
          className="memory-words"
          onClick={(event) => {
            if ((event.target as Element).closest('a')) return;
            // Somebody who marks words wants to copy them
            if (window.getSelection()?.isCollapsed === false) return;
            button.current?.click();
          }}
        >
          {shown}
        </div>
        {pencil}
      </>
    );
  }
  return (
    <li className="memory-line" data-line={id} data-kind={kind} data-fresh={fresh ? '' : undefined} data-locked={locked ? '' : undefined}>
      {line}
    </li>
  );
}

export const NoteLine = memo(NoteLineInner);
