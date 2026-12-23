/** The lines of one section, with the box where one of them is being changed. */

import { useContext, type ReactNode } from 'react';
import { LineBox } from './LineBox';
import { NestedNotes, NoteLine } from './NoteLine';
import { LinesContext } from './linesContext';
import type { ShownSection } from './notesView';

interface NotesLinesProps {
  shown: ShownSection;
  /** What the lines stand under: "Team", "Monday 23 November". */
  under: string;
  /** Where the file was cut off, if it was: the line that reaches there is not all here. */
  cutAt: number | null;
}

export function NotesLines({ shown, under, cutAt }: NotesLinesProps) {
  const page = useContext(LinesContext);
  if (!page) return null;
  const { open } = page;
  const box = (was: string, forget: boolean, below?: ReactNode) => (
    <LineBox
      key="box"
      agentId={page.agentId}
      was={was}
      label={`A line under ${under}`}
      hint={`What should ${page.agentName} remember?`}
      trouble={page.trouble}
      saving={page.saving}
      place={open}
      takesFocus={page.takesFocus}
      onSave={page.onSave}
      onCancel={page.onCancel}
      onForget={forget ? page.onForget : undefined}
    >
      {below}
    </LineBox>
  );
  const lines = shown.lines.map(({ key, line }) => (key === shown.boxOn && open?.kind === 'line'
    ? box(open.line.text, true, line.nested !== '' && <NestedNotes text={line.nested} words={page.words} onOpenPath={page.onOpenPath} />)
    : (
      <NoteLine
        key={key}
        id={key}
        kind={line.kind}
        // A list item that starts with a block has no words of its own: all of it shows as it is written
        text={line.kind === 'item' && line.own === null ? `${line.marker} ${line.text}` : line.text}
        nested={line.nested}
        inPlace={line.own !== null}
        locked={cutAt !== null && line.end >= cutAt}
        fresh={page.fresh === key}
        words={page.words}
        onOpen={page.onOpen}
        onOpenPath={page.onOpenPath}
      />
    )));
  // In one list with the others, so it stays the same box, with its cursor, when its line is taken away
  if (shown.boxAtEnd) lines.push(box('', false));
  return lines.length === 0 ? null : <ul className="memory-lines">{lines}</ul>;
}
