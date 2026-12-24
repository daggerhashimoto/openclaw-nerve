/** The parts of the page that hold lines: a section of MEMORY.md, and the files of a day. */

import { useContext, type ReactNode } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { PanelPart, useChanges } from '@/features/workspace/panel';
import { LinesContext } from './linesContext';
import type { NotesFileName } from './notesApi';
import { sectionAddress } from './notesEdit';
import { plainTitle, SAVED, type NotesSection } from './notesFile';
import { NotesLines } from './NotesLines';
import type { ShownFile, ShownSection } from './notesView';
import { textPageId } from './textPages';

const nameOf = ({ title }: NotesSection) => (title === null ? SAVED : plainTitle(title));

/** Add a line and Edit as text, for a section or a whole file. */
function Tools({ file, section, whole }: { file: NotesFileName; section: NotesSection; whole: boolean }) {
  const page = useContext(LinesContext);
  const changes = useChanges();
  // What a search left out cannot be seen, so nothing is added to it
  if (!page || page.words.length > 0) return null;
  return (
    <div className="memory-tools">
      <WordButton {...changes} onClick={() => page.onAddLine(file, section)}>Add a line</WordButton>
      <WordButton
        {...changes}
        data-row={textPageId({ agentId: page.agentId, file, section: whole ? null : sectionAddress(section) })}
        onClick={(event) => page.onEditText(file, section, { detail: event.detail })}
      >
        Edit as text
      </WordButton>
    </div>
  );
}

/** A section of MEMORY.md. */
export function SectionPart({ shown }: { shown: ShownSection }) {
  const name = nameOf(shown.section);
  return (
    <PanelPart className="memory-part" data-part={shown.key} aria-label={name} name={name} margin={<Tools file={null} section={shown.section} whole={false} />}>
      <NotesLines shown={shown} under={name} cutAt={null} />
    </PanelPart>
  );
}

interface FilePartsProps {
  files: readonly ShownFile[];
  /** "Today", or "Other notes". */
  name: string;
  /** The same for screen readers, and for the boxes: "Monday 23 November". */
  label: string;
  /** The date of a day, for the way to it. */
  date?: string;
  /** What stands under the name. */
  words?: ReactNode;
  className?: string;
  /** What stands above the first line. */
  above?: ReactNode;
}

/** The files of one day, or the ones without a day: a part each, with its own tools, under one name. */
export function FileParts({ files, name, label, date, words, className = '', above }: FilePartsProps) {
  return files.map(({ file, notes, sections, cut }, i) => {
    const own = file ?? '';
    // `2026-11-23-standup` is the standup of its day
    const called = date ? own.slice(date.length).replace(/^[-_.]/, '') : notes.title ?? own;
    return (
      <PanelPart
        key={i === 0 ? 'first' : own}
        className={`memory-part ${className}`}
        data-part={`file:${own}`}
        data-day={i === 0 ? date : undefined}
        data-more={i > 0 ? '' : undefined}
        aria-label={i === 0 ? label : `${label}, ${called}`}
        name={i === 0 ? name : undefined}
        margin={(
          <>
            {i === 0 && words}
            {called !== '' && <p className="type-small memory-file leading-[1.3rem]">{called}</p>}
            {!cut && <Tools file={file} section={notes.sections[notes.sections.length - 1]} whole />}
          </>
        )}
      >
        {i === 0 && above}
        {sections.map((shown) => (
          <div key={shown.key} className="memory-entry">
            {shown.section.title !== null && <h4 className="type-card memory-entry-name">{plainTitle(shown.section.title)}</h4>}
            <NotesLines shown={shown} under={shown.section.title === null ? label : plainTitle(shown.section.title)} cutAt={cut ? notes.text.length : null} />
          </div>
        ))}
        {cut && <p className="type-small memory-said">This file is longer than what is shown here. Open memory/{own}.md in Files for all of it.</p>}
      </PanelPart>
    );
  });
}
