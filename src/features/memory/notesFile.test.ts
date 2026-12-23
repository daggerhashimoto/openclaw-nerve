import { describe, expect, it } from 'vitest';
import { notesIn, parseNotes, type NotesLine } from './notesFile';

const rows = (...lines: string[]) => lines.join('\n');
const linesOf = (text: string): NotesLine[] => parseNotes(text).sections.flatMap((section) => section.lines);
const kinds = (text: string) => linesOf(text).map((line) => line.kind);

describe('parseNotes', () => {
  it('splits a file at its ## headings, in the order of the file', () => {
    const file = parseNotes(rows('# MEMORY.md', '', '## Garden', '- Seeds arrive in May.', '', '## House', 'Bo waters the plants', ''));
    expect(file.title).toBe('MEMORY.md');
    expect(file.sections.map((section) => [section.title, section.lines.map((line) => line.text)])).toEqual([
      ['Garden', ['Seeds arrive in May.']], ['House', ['Bo waters the plants']],
    ]);
  });

  it('keeps the exact place of every line', () => {
    const text = '## A\r\n\r\n-  one **bold**  \r\n1) two\r\n';
    const [one, two] = linesOf(text);
    expect(text.slice(one.start, one.end)).toBe('-  one **bold**  ');
    expect(text.slice(one.own!.start, one.own!.end)).toBe('one **bold**');
    expect(one).toMatchObject({ kind: 'item', marker: '-', text: 'one **bold**' });
    expect(text.slice(two.start, two.end)).toBe('1) two');
    expect(two.marker).toBe('1)');
  });

  it('makes a bullet one line with everything indented under it', () => {
    const lines = linesOf(rows(
      '- Main point', '  goes on here', '  - nested', '    - deeper', '', '  A second paragraph', '', '  ```', '  - code', '  ```', '- Next', '1. First', '   - under a number',
    ));
    expect(lines.map((line) => line.text)).toEqual(['Main point goes on here', 'Next', 'First']);
    expect(lines[0].nested).toBe(rows('- nested', '  - deeper', '', 'A second paragraph', '', '```', '- code', '```'));
    expect(lines[2].nested).toBe('- under a number');
  });

  it('counts tabs and a single space as indented', () => {
    expect(linesOf(rows('- one', '\t- under', ' - also under', '- two')).map((line) => line.text)).toEqual(['one', 'two']);
  });

  it('makes a paragraph one line, however it is wrapped', () => {
    const [first, second] = linesOf(rows('A long thought', 'over two rows.', '', 'Another.'));
    expect(first).toMatchObject({ kind: 'text', text: 'A long thought over two rows.' });
    expect(second.text).toBe('Another.');
  });

  it('shows ### as a small heading inside the section', () => {
    const file = parseNotes(rows('## A', '### Small ###', '- one'));
    expect(file.sections).toHaveLength(1);
    expect(file.sections[0].lines[0]).toMatchObject({ kind: 'heading', marker: '###', text: 'Small' });
  });

  it('keeps tables, code and quotes whole', () => {
    const table = rows('| a | b |', '|---|:-:|', '| 1 | 2 |');
    const code = rows('```bash', '## not a section', '- not a bullet', '', '```');
    const quote = rows('> said', '> - so');
    const lines = linesOf(rows('## A', table, '', code, quote, '', '    indented code', '- after'));
    expect(lines.map((line) => line.kind)).toEqual(['table', 'code', 'quote', 'code', 'item']);
    expect(lines.slice(0, 3).map((line) => line.text)).toEqual([table, code, quote]);
    expect(lines[0].own).toBeNull();
  });

  it('puts what stands before the first ## into a part without a title', () => {
    const file = parseNotes(rows('# MEMORY.md', '- loose', '## A', '- one'));
    expect(file.sections.map((section) => section.title)).toEqual([null, 'A']);
    expect(file.sections[0].lines.map((line) => line.text)).toEqual(['loose']);
  });

  it('takes # headings for headings when there are several', () => {
    const file = parseNotes(rows('# Team', '- a', '# Decisions', '- b'));
    expect(file.title).toBeNull();
    expect(kinds(file.text)).toEqual(['heading', 'item', 'heading', 'item']);
  });

  it('keeps sections of the same name and equal lines apart', () => {
    const file = parseNotes(rows('## Notes', '- same', '- same', '## Notes', '- same'));
    expect(file.sections.map((section) => [section.title, section.occurrence, section.lines.length])).toEqual([['Notes', 0, 2], ['Notes', 1, 1]]);
  });

  it('leaves front matter out of the notes, but not a rule at the top', () => {
    const file = parseNotes(rows('---', 'kind: memory', 'tags:', '  - a', '---', '# M', '- one'));
    expect(file.text.slice(file.frontMatter!.start, file.frontMatter!.end)).toBe(rows('---', 'kind: memory', 'tags:', '  - a', '---'));
    expect([file.title, kinds(file.text)]).toEqual(['M', ['item']]);
    expect(parseNotes(rows('---', 'Some words', '- one', '---')).frontMatter).toBeNull();
    expect(parseNotes(rows('---', '## A', '- one', '---')).sections.map((section) => section.title)).toEqual([null, 'A']);
  });

  it('knows a comment, which renders as nothing', () => {
    expect(kinds(rows('<!-- observed: 2026-11-23 -->', '- one', '', '<details>', 'more', '</details>'))).toEqual(['comment', 'item', 'html']);
  });

  it('does not take a year or a hashtag for a list or a heading', () => {
    expect(linesOf(rows('It was in', '1984. A good year', '#launch')).map((line) => line.text)).toEqual(['It was in 1984. A good year #launch']);
  });

  it('counts only what is a note', () => {
    expect(notesIn(parseNotes(rows('# Day', '## A', '### Small', '- one', '---', 'two', '<!-- x -->')))).toBe(2);
  });

  it.each(['', '\n', '\uFEFF', '\uFEFF# Title', '# Title', '## A', '-', '```', '---', '- \n-', '|'])('reads %j without losing anything', (text) => {
    const file = parseNotes(text);
    expect(file.text).toBe(text);
    expect(file.sections.length).toBeGreaterThan(0);
  });

  it('covers every word of any file exactly once', () => {
    let seed = 3;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pool = ['', '', 'words', '- one', '  - two', '  more', '## S', '### H', '# T', '| a | b |', '|---|---|', '```', '> q', '---', '===', '<!-- c -->', '<div>', '\tcode', '1. n', '7) m', '- '];
    for (let n = 0; n < 1500; n++) {
      const eol = random() < 0.3 ? '\r\n' : '\n';
      const text = Array.from({ length: random() * 14 }, () => pool[Math.floor(random() * pool.length)]).join(eol);
      const file = parseNotes(text);
      let at = 0;
      let covered = '';
      const ranges = file.sections.flatMap((section) => section.lines);
      for (const line of ranges) {
        expect(line.start).toBeGreaterThanOrEqual(at);
        expect(line.start === 0 || text[line.start - 1] === '\n').toBe(true);
        expect(line.end === text.length || /^\r?\n/.test(text.slice(line.end))).toBe(true);
        if (line.own) {
          expect(line.own.start).toBeGreaterThanOrEqual(line.start);
          expect(line.own.end).toBeLessThanOrEqual(line.end);
          expect(text.slice(line.own.start, line.own.end).split(/\s+/).join(' ').trim()).toBe(line.text.split(/\s+/).join(' ').trim());
        }
        covered += text.slice(line.start, line.end);
        at = line.end;
      }
      // What is in no line is the front matter, the title, the ## headings and blank rows.
      const words = (value: string) => value.replace(/\s/g, '').length;
      const headings = file.sections.filter((section) => section.title !== null).reduce((sum, section) => sum + words(text.slice(section.start, section.bodyStart)), 0);
      const title = file.title === null ? 0 : words(text.slice(file.frontMatter?.end ?? 0, text.length)) - words(covered) - headings;
      expect(words(covered) + headings + title + (file.frontMatter ? words(text.slice(0, file.frontMatter.end)) : 0)).toBe(words(text));
      if (file.title !== null) expect(title).toBeLessThan(words(file.title) + 4);
    }
  });
});
