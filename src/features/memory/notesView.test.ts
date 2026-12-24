import { describe, expect, it } from 'vitest';
import type { OpenPlace } from './memoryDrafts';
import { lineAddress } from './notesEdit';
import { parseNotes } from './notesFile';
import { boxPlaceIn, searchOf, showFile } from './notesView';

const TEXT = '## House\n- Rent\n### Garden\n- Water the plants\n### Cellar\n- Wine\n---\n<!-- old -->\n\n## Empty\n\n## Plants\n- Basil\n';

function openAt(text: string, words: string): OpenPlace {
  const notes = parseNotes(text);
  for (const section of notes.sections) {
    const line = section.lines.find((candidate) => candidate.text === words);
    if (line) return { file: null, kind: 'line', line: lineAddress(notes, section, line) };
  }
  throw new Error(words);
}

const shown = (text: string, search: string | null = null, open: OpenPlace | null = null, file: string | null = null) => {
  const view = showFile({ file, notes: parseNotes(text), cut: false }, search === null ? null : searchOf(search), open);
  return { count: view.count, sections: view.sections.map(({ section, lines }) => [section.title, ...lines.map(({ line }) => line.text)]), view };
};

describe('what shows of a file', () => {
  it('shows all sections with their lines, and leaves out what renders as nothing', () => {
    expect(shown(TEXT).sections).toEqual([['House', 'Rent', 'Garden', 'Water the plants', 'Cellar', 'Wine'], ['Empty'], ['Plants', 'Basil']]);
    expect(shown('# MEMORY.md\n').sections).toEqual([]);
  });

  it('keeps the lines that match with the small headings above them, and a section whole when its name does', () => {
    expect(shown(TEXT, 'plants')).toMatchObject({ count: 2, sections: [['House', 'Garden', 'Water the plants'], ['Plants', 'Basil']] });
    expect(shown(TEXT, 'nothing here')).toMatchObject({ count: 0, sections: [] });
  });

  it('finds a day by digits in its name, and not every day by the year', () => {
    const day = (query: string) => shown('- A line\n', query, null, '2026-12-12-2100').count;
    expect([day('2100'), day('21:00'), day('12-12'), day('2026-12')]).toEqual([1, 1, 1, 1]);
    expect([day('2026'), day('12'), day('day')]).toEqual([0, 0, 0]);
  });

  it('keeps the open line on the page, also when it does not match', () => {
    const { view, count } = shown(TEXT, 'basil', openAt(TEXT, 'Rent'));
    expect(count).toBe(1);
    expect(view.sections[0].boxOn).toBe(view.sections[0].lines[0].key);
  });

  it('gives equal lines names of their own', () => {
    const { view } = shown('## A\n- same\n- same\n\n## A\n- same\n');
    const keys = view.sections.flatMap(({ lines }) => lines.map(({ key }) => key));
    expect(new Set(keys).size).toBe(3);
  });
});

describe('where the open box stands', () => {
  const at = (text: string, words: string, now: string) => {
    const place = boxPlaceIn(parseNotes(now), openAt(text, words));
    return place && [place.section.title, place.line?.text ?? null];
  };

  it('stays with its line, and with what stands between the same two lines', () => {
    expect(at(TEXT, 'Rent', TEXT.replace('- Rent', '- New\n- Rent'))).toEqual(['House', 'Rent']);
    expect(at('- a\n- b\n- c\n', 'b', '- a\n- other\n- c\n')).toEqual([null, 'other']);
  });

  it('goes to the end of its section when the line is gone, and nowhere without the section', () => {
    expect(at('- a\n- b\n- c\n', 'b', '- a\n- c\n')).toEqual([null, null]);
    expect(at('## A\n- x\n- b\n- y\n', 'b', '## A\n- x\n- y\n- x\n- z\n')).toEqual(['A', null]);
    expect(at(TEXT, 'Rent', '## Other\n- Rent\n')).toBeNull();
  });
});
