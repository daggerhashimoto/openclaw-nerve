import { describe, expect, it } from 'vitest';
import {
  applyEdit, editBetween, findLine, lineAddress, planChange, planUndo, sectionAddress, sectionSource, type NotesChange, type NotesPlan,
} from './notesEdit';
import { parseNotes, type NotesLine, type NotesSection } from './notesFile';

const rows = (...lines: string[]) => lines.join('\n');

function lineOf(text: string, words: string, skip = 0) {
  const file = parseNotes(text);
  const found = file.sections.flatMap((section) => section.lines.map((line) => ({ section, line }))).filter(({ line }) => line.text === words)[skip];
  if (!found) throw new Error(`No line reads ${words}`);
  return lineAddress(file, found.section, found.line);
}

function edited(plan: NotesPlan) {
  if (plan.result !== 'edit') throw new Error(`Expected an edit, got ${plan.result}`);
  return plan;
}

/** Plans a change, has the server write it, and checks that Undo brings every byte back. */
function written(text: string, change: NotesChange): string {
  const plan = edited(planChange(text, change));
  expect(applyEdit(text, plan.edit)).toBe(plan.text);
  const back = edited(planUndo(plan.text, plan.undo));
  expect(applyEdit(plan.text, back.edit)).toBe(text);
  return plan.text;
}

const change = (text: string, words: string, typed: string, skip = 0) => written(text, { kind: 'change', line: lineOf(text, words, skip), text: typed });
const forget = (text: string, words: string, skip = 0) => written(text, { kind: 'forget', line: lineOf(text, words, skip) });
const add = (text: string, title: string | null, typed: string, occurrence = 0) => written(text, { kind: 'add', section: { title, occurrence }, text: typed });

const MEMORY = rows(
  '# MEMORY.md', '', '## House', '', '- Rent is due Monday at 09:00', '- Bo waters the plants  ', '  - and the herbs', '', '',
  '## Decisions', '1. The move was in May', '2. Paint the hall', '', '| a | b |', '|---|---|', '| 1 | 2 |', '',
);

describe('changing a line', () => {
  it('changes that line of the file and nothing else', () => {
    expect(change(MEMORY, 'Rent is due Monday at 09:00', 'Rent is due Tuesday at 10:00')).toBe(MEMORY.replace('Monday at 09:00', 'Tuesday at 10:00'));
  });

  it('leaves the bullet, the spaces after the words and what is indented under it', () => {
    expect(change(MEMORY, 'Bo waters the plants', 'Ada does')).toBe(MEMORY.replace('Bo waters the plants', 'Ada does'));
    expect(change('  *   one\t\r\n', 'one', 'two')).toBe('  *   two\t\r\n');
  });

  it('sends the smallest range: the row it stands on', () => {
    const { edit } = edited(planChange(MEMORY, { kind: 'change', line: lineOf(MEMORY, 'Paint the hall'), text: 'Leave the hall' }));
    expect(edit).toEqual({ at: MEMORY.indexOf('2. Paint'), baseContent: '2. Paint the hall\n', content: '2. Leave the hall\n' });
  });

  it('turns line breaks into spaces, and several rows into one', () => {
    expect(change(rows('- one', '  goes on', '- two'), 'one goes on', 'one\nstays\n\n short ')).toBe(rows('- one stays short', '- two'));
  });

  it('writes nothing when the words are the same, also over several rows', () => {
    const text = rows('- one', '  goes on', '- two');
    expect(planChange(text, { kind: 'change', line: lineOf(text, 'one goes on'), text: ' one goes on ' })).toEqual({ result: 'same' });
  });

  it('forgets the line when no text is left', () => {
    expect(change(MEMORY, 'Paint the hall', '  \n ')).toBe(MEMORY.replace('2. Paint the hall\n', ''));
  });

  it('keeps Windows line ends and a missing one at the end', () => {
    expect(change('## A\r\n- one\r\n- two', 'two', 'three')).toBe('## A\r\n- one\r\n- three');
    expect(change('## A\r\n- one\r\n- two', 'one', 'three')).toBe('## A\r\n- three\r\n- two');
  });

  it('changes the second of two equal lines, and a line in the second of two equal sections', () => {
    expect(change('- same\n- same\n- other', 'same', 'new', 1)).toBe('- same\n- new\n- other');
    expect(change('## A\n- same\n## A\n- same\n', 'same', 'new', 1)).toBe('## A\n- same\n## A\n- new\n');
  });

  it.each(['## House', '```', '# Big', '<!-- open', '~~~ x'])('does not let %j take over the lines below', (typed) => {
    const text = rows('# M', '## A', 'A paragraph', '', '- one', '', '- two', '');
    expect(change(text, 'A paragraph', typed)).toBe(text.replace('A paragraph', () => `\\${typed}`));
  });

  it('gives an empty bullet words without taking in the row below it', () => {
    expect(change('-\nbelow\n', '', 'words')).toBe('- words\n\nbelow\n');
  });

  it('leaves what looks like code or a pattern as it was typed', () => {
    expect(change('- one\n- two', 'one', 'Costs $& and $1, `a|b` **so**')).toBe('- Costs $& and $1, `a|b` **so**\n- two');
  });
});

describe('forgetting a line', () => {
  it('takes the line with everything under it, and no other byte', () => {
    expect(forget(MEMORY, 'Bo waters the plants')).toBe(MEMORY.replace('- Bo waters the plants  \n  - and the herbs\n', ''));
  });

  it('keeps blank rows, line ends and the last line as they are', () => {
    expect(forget('a\r\n\r\nb\r\n\r\nc', 'b')).toBe('a\r\n\r\n\r\nc');
    expect(forget('- a\n- b', 'b')).toBe('- a\n');
    expect(forget('- a', 'a')).toBe('');
  });

  it('does not let the paragraphs around it run together', () => {
    expect(forget('before\n### Small\nafter\n', 'Small')).toBe('before\n\nafter\n');
  });

  it('carries a neighbour along when it is taken back, since an empty text has no place', () => {
    const plan = edited(planChange(MEMORY, { kind: 'forget', line: lineOf(MEMORY, 'Rent is due Monday at 09:00') }));
    const back = edited(planUndo(plan.text, plan.undo));
    expect(back.edit).toEqual({
      at: MEMORY.indexOf('## House'), baseContent: '## House\n\n', content: '## House\n\n- Rent is due Monday at 09:00\n',
    });
  });

  it('takes away a table and brings it back', () => {
    const table = rows('| a | b |', '|---|---|', '| 1 | 2 |');
    expect(forget(MEMORY, table)).toBe(MEMORY.replace(`${table}\n`, ''));
  });
});

describe('adding a line', () => {
  it('adds a bullet after the last words of the section', () => {
    expect(add('## A\n- one\n\n## B\n- two\n', 'A', 'new\nline')).toBe('## A\n- one\n- new line\n\n## B\n- two\n');
  });

  it('goes on with the bullets or numbers that are there', () => {
    expect(add('## A\n  * one\n', 'A', 'two')).toBe('## A\n  * one\n  * two\n');
    expect(add('## A\n8. one\n9. two\n', 'A', 'three')).toBe('## A\n8. one\n9. two\n10. three\n');
  });

  it('keeps line ends, also a missing one at the end', () => {
    expect(add('## A\r\n- one', 'A', 'two')).toBe('## A\r\n- one\r\n- two');
    expect(add('## A\r\n- one\r\n', 'A', 'two')).toBe('## A\r\n- one\r\n- two\r\n');
  });

  it('fills an empty section, a day without entries and an empty file', () => {
    expect(add('## A\n\n## B\n', 'A', 'one')).toBe('## A\n- one\n\n## B\n');
    expect(add('# 2026-11-23\n', null, 'one')).toBe('# 2026-11-23\n- one\n');
    expect(add('', null, 'one')).toBe('- one\n');
  });

  it('puts a line into the part before the first heading when there is none yet', () => {
    expect(add('---\nkind: memory\n---\n# M\n\n## A\n- one\n', null, 'first')).toBe('---\nkind: memory\n---\n# M\n- first\n\n## A\n- one\n');
    expect(add('## A\n- one\n', null, 'first')).toBe('- first\n## A\n- one\n');
  });

  it('stays out of code and HTML at the end of the section', () => {
    expect(add('## A\n<div>\nx\n\n## B\n', 'A', 'new')).toBe('## A\n<div>\nx\n\n- new\n\n## B\n');
    expect(add('## A\n- one\n\n```\ncode\n', 'A', 'new')).toBe('## A\n- one\n\n- new\n```\ncode\n');
  });

  it('adds nothing when nothing was typed, and says when the section is gone', () => {
    expect(planChange('## A\n', { kind: 'add', section: { title: 'A', occurrence: 0 }, text: ' \n' })).toEqual({ result: 'same' });
    expect(planChange('## A\n', { kind: 'add', section: { title: 'B', occurrence: 0 }, text: 'x' })).toEqual({ result: 'changed' });
  });
});

describe('a section as text', () => {
  const open = (text: string, title: string) => {
    const file = parseNotes(text);
    const section = file.sections.find((other) => other.title === title)!;
    return { section: sectionAddress(section), opened: sectionSource(file, section) };
  };

  it('saves only the rows that changed, with the line ends of the file', () => {
    const text = '## A\r\n- one\r\n- two\r\n\r\n## B\r\n- three\r\n';
    const section = open(text, 'A');
    const plan = edited(planChange(text, { kind: 'section', ...section, text: '## A\n- one\n- 2\n\n' }));
    expect(plan.edit).toEqual({ at: text.indexOf('- two'), baseContent: '- two\r\n', content: '- 2\r\n' });
    expect(written(text, { kind: 'section', ...section, text: '## New name\n- one' })).toBe('## New name\r\n- one\r\n## B\r\n- three\r\n');
  });

  it('deletes a section, and brings it back even when the file has changed since', () => {
    const text = '## A\n- one\n\n## B\n- three\n';
    const section = open(text, 'A');
    const plan = edited(planChange(text, { kind: 'section', ...section, text: '' }));
    expect(plan.text).toBe('## B\n- three\n');
    expect(applyEdit(plan.text, edited(planUndo(plan.text, plan.undo)).edit)).toBe(text);
    expect(edited(planUndo('## B\n- four\n', plan.undo)).text).toBe('## B\n- four\n\n## A\n- one\n\n');
  });

  it('starts a new section at the end of the file', () => {
    expect(written('## A\n- one', { kind: 'section', section: { title: 'B', occurrence: 0 }, opened: '', text: '## B\n- two\n' })).toBe('## A\n- one\n\n## B\n- two');
    expect(written('', { kind: 'section', section: { title: 'B', occurrence: 0 }, opened: '', text: '## B\n- two\n' })).toBe('## B\n- two\n');
  });

  it('does not write over a section that changed', () => {
    const text = '## A\n- one\n';
    expect(planChange('## A\n- one\n- more\n', { kind: 'section', ...open(text, 'A'), text: '## A\n- 1\n' })).toEqual({ result: 'changed' });
  });
});

describe('planning again after a 409', () => {
  const text = '## A\n- one\n- two\n\n## B\n- two\n- three\n';
  const typed: NotesChange = { kind: 'change', line: lineOf(text, 'two'), text: 'TWO' };

  it('puts the change into the newer text when the line still reads as it did', () => {
    const newer = '# New title\n\n## A\n- zero\n- one\n- two\n- appended\n\n## B\n- two\n- three\n';
    const first = edited(planChange(text, typed));
    expect(applyEdit(newer, first.edit)).toBeNull();
    expect(edited(planChange(newer, typed)).text).toBe(newer.replace('- two\n- appended', '- TWO\n- appended'));
  });

  it('says so when the line changed, went away or is in another section', () => {
    for (const newer of ['## A\n- one\n- two!\n\n## B\n- two\n', '## A\n- one\n\n## B\n- two\n- three\n', '## C\n- one\n- two\n']) {
      expect(planChange(newer, typed)).toEqual({ result: 'changed' });
    }
  });

  it('tells equal lines apart by their neighbours when one was added', () => {
    const same = '- a\n- same\n- b\n- same\n- c\n';
    const second: NotesChange = { kind: 'change', line: lineOf(same, 'same', 1), text: 'new' };
    expect(edited(planChange(`- same\n${same}`, second)).text).toBe('- same\n- a\n- same\n- b\n- new\n- c\n');
    expect(planChange('- same\n- same\n- same\n', second)).toEqual({ result: 'changed' });
  });

  it('does not take an equal line in another section of the same name for the one that changed', () => {
    const twice = '## A\n- same\n## A\n- same\n';
    const first: NotesChange = { kind: 'change', line: lineOf(twice, 'same'), text: 'new' };
    expect(planChange('## A\n- other\n## A\n- same\n', first)).toEqual({ result: 'changed' });
  });

  it('finds the line when the first of two sections with one name is gone', () => {
    const second: NotesChange = { kind: 'change', line: lineOf('## A\n- x\n## A\n- y\n', 'y'), text: 'Y' };
    expect(edited(planChange('## A\n- y\n', second)).text).toBe('## A\n- Y\n');
  });

  it('follows a numbered line that got another number', () => {
    const second: NotesChange = { kind: 'change', line: lineOf('1. a\n2. b\n', 'b'), text: 'B' };
    expect(edited(planChange('1. new\n2. a\n3. b\n', second)).text).toBe('1. new\n2. a\n3. B\n');
  });

  it('does not forget more than was on the screen', () => {
    const gone: NotesChange = { kind: 'forget', line: lineOf(text, 'one') };
    expect(planChange('## A\n- one\n  - a new thought under it\n- two\n', gone)).toEqual({ result: 'changed' });
    // Changing its own words leaves the new thought where it is.
    expect(edited(planChange('## A\n- one\n  - new\n', { kind: 'change', line: lineOf(text, 'one'), text: '1' })).text).toBe('## A\n- 1\n  - new\n');
  });

  it('adds after what was added meanwhile', () => {
    expect(edited(planChange('## A\n- one\n- theirs\n', { kind: 'add', section: { title: 'A', occurrence: 0 }, text: 'mine' })).text).toBe('## A\n- one\n- theirs\n- mine\n');
  });

  it.each([
    ['between its neighbours', '# New\n- a\n- c\n- d\n', '# New\n- a\n- b\n- c\n- d\n'],
    ['after the line above', '- a\n- X\n- d\n', '- a\n- b\n- X\n- d\n'],
    ['before the line below', '- X\n- c\n- d\n', '- X\n- b\n- c\n- d\n'],
    ['at the end when both are gone', '- X\n- d\n', '- X\n- d\n- b\n'],
  ])('brings a forgotten line back %s', (_, now, expected) => {
    const before = '- a\n- b\n- c\n- d\n';
    const { undo } = edited(planChange(before, { kind: 'forget', line: lineOf(before, 'b') }));
    expect(edited(planUndo(now, undo)).text).toBe(expected);
  });

  it('takes back a change and an added line on a newer text', () => {
    const changed = edited(planChange(text, typed));
    expect(edited(planUndo(`- first\n${changed.text}`, changed.undo)).text).toBe(`- first\n${text}`);
    const added = edited(planChange(text, { kind: 'add', section: { title: 'A', occurrence: 0 }, text: 'new' }));
    expect(edited(planUndo(added.text.replace('- three', '- 3'), added.undo)).text).toBe(text.replace('- three', '- 3'));
    expect(planUndo(added.text.replace('- new', '- new and more'), added.undo)).toEqual({ result: 'changed' });
  });
});

describe('editBetween', () => {
  it('carries a row with words along, even across blank ones', () => {
    expect(editBetween('a\n\n\nb\n', 'a\n\n\nnew\nb\n')).toEqual({ at: 0, baseContent: 'a\n\n\n', content: 'a\n\n\nnew\n' });
    expect(editBetween('\n\nb\n', 'new\n\n\nb\n')).toEqual({ at: 0, baseContent: '\n\nb\n', content: 'new\n\n\nb\n' });
  });

  it('is empty only for an empty file', () => {
    expect(editBetween('', 'a')).toEqual({ at: 0, baseContent: '', content: 'a' });
    expect(editBetween('a', 'a')).toBeNull();
  });
});

describe('any file', () => {
  let seed = 11;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const POOL = [
    '', '', '', 'Some words', 'more words  ', '- one', '- one', '- two', '* star', '1. first', '2. second', '  - nested', '    - deeper', '  going on',
    '## A', '## A', '## B', '### Small', '# Top', '| a | b |', '|---|---|', '| 1 | 2 |', '```', '~~~', '> quote', '---', '<!-- note -->', '<div>', '\ttab', '-', 'ünï 🎈 çöde',
  ];
  const files = Array.from({ length: 700 }, () => {
    const eol = pick(['\n', '\n', '\r\n']);
    const parts = Array.from({ length: 1 + random() * 12 }, () => pick(POOL) + (random() < 0.05 ? pick(['\n', '\r\n']) : eol));
    const text = parts.join('');
    return random() < 0.3 ? text.replace(/\r?\n$/, '') : text;
  });
  const all = (text: string) => {
    const file = parseNotes(text);
    return file.sections.flatMap((section) => section.lines.map((line) => ({ section, line, address: lineAddress(file, section, line) })));
  };
  // One # heading alone is the title of the file and no line, so these come and go with each other.
  const said = (found: Array<{ section: NotesSection; line: NotesLine }>) => found.filter(({ line }) => line.marker !== '#').map(({ section, line }) => (
    [section.title, section.occurrence, line.kind, line.text, line.nested].join('|')));

  /** Indented rows join the bullet above them once nothing stands in between, blank row or not. */
  const joinsAbove = (text: string, line: NotesLine) => /^\r?\n(?:[ \t]*\r?\n)*[ \t]+\S/.test(text.slice(line.end));

  it('keeps every byte around a changed or forgotten line, and Undo brings all of them back', () => {
    let changes = 0;
    for (const text of files) {
      const lines = all(text);
      lines.forEach(({ line, address }) => {
        if (line.marker === '#') return;
        expect(findLine(parseNotes(text), address)?.line.start).toBe(line.start);
        const others = said(lines.filter((other) => other.line !== line));

        const without = written(text, { kind: 'forget', line: address });
        const next = /\n/.test(text.slice(line.end)) ? text.indexOf('\n', line.end) + 1 : text.length;
        expect(without.startsWith(text.slice(0, line.start)) && without.endsWith(text.slice(next))).toBe(true);
        expect(without.slice(line.start, without.length - (text.length - next)).trim()).toBe('');
        if (!joinsAbove(text, line)) expect(said(all(without))).toEqual(others);

        if (!line.own || line.text === 'Changed') return;
        const after = written(text, { kind: 'change', line: address, text: 'Changed' });
        expect(after.startsWith(text.slice(0, line.own.start)) && after.endsWith(text.slice(line.own.end))).toBe(true);
        expect(after.slice(line.own.start, after.length - (text.length - line.own.end)).trim()).toBe('Changed');
        expect(said(all(after).filter((other) => other.line.start !== line.start))).toEqual(others);
        changes++;
      });
    }
    expect(changes).toBeGreaterThan(1000);
  });

  it('adds a line to any section without touching the rest', () => {
    for (const text of files) {
      for (const section of parseNotes(text).sections) {
        const after = add(text, section.title, 'Added', section.occurrence);
        const lines = said(all(after));
        const at = lines.findIndex((line) => line.endsWith('|item|Added|'));
        expect(at).toBeGreaterThanOrEqual(0);
        expect(lines.filter((_, i) => i !== at)).toEqual(said(all(text)));
      }
    }
  });

  it('lets two people change different lines of one file, in either order', () => {
    let pairs = 0;
    for (const text of files) {
      const lines = all(text).filter(({ line }) => line.own && line.text !== '');
      if (lines.length < 2) continue;
      const [a, b] = [pick(lines), pick(lines)];
      if (a.line === b.line || a.line.text === b.line.text) continue;
      const mine: NotesChange = { kind: 'change', line: a.address, text: 'Mine' };
      const theirs = edited(planChange(text, { kind: 'change', line: b.address, text: 'Theirs' })).text;
      const both = edited(planChange(theirs, mine));
      expect(all(both.text).map(({ line }) => line.text)).toEqual(expect.arrayContaining(['Mine', 'Theirs']));
      // Taking mine back leaves theirs alone.
      expect(edited(planUndo(both.text, both.undo)).text).toBe(theirs);
      pairs++;
    }
    expect(pairs).toBeGreaterThan(200);
  });

  it('brings a forgotten line back after somebody else added one', () => {
    for (const text of files) {
      const lines = all(text);
      if (lines.length === 0) continue;
      const { section, line, address } = pick(lines);
      // Code that nothing closes takes in all that follows, so it comes back longer than it was.
      if (line.marker === '#' || line.kind === 'code' || line.kind === 'html') continue;
      if (joinsAbove(text, line)) continue;
      const plan = edited(planChange(text, { kind: 'forget', line: address }));
      const back = edited(planUndo(`${plan.text}${plan.text === '' || plan.text.endsWith('\n') ? '' : '\n'}\n## Zoo\n- theirs\n`, plan.undo));
      expect(said(all(back.text))).toContain(said([{ section, line }])[0]);
      expect(back.text).toContain('- theirs');
    }
  });

  it('never sends an edit without words to hold on to', () => {
    for (const text of files) {
      for (const { address } of all(text)) {
        const { edit } = edited(planChange(text, { kind: 'forget', line: address }));
        expect(edit.baseContent.trim()).not.toBe('');
      }
    }
  });
});
