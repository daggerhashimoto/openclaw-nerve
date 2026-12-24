/** The rules for a change to a notes file: what is a section, an item and code, and what stays as it is. */
import { describe, expect, it } from 'vitest';
import { appendItem, deleteItem, deleteSection, itemText, readNoteLines, replaceRange, sectionTitle } from './memory-text.js';

const titles = (content: string) => readNoteLines(content).map(sectionTitle).filter((title) => title !== null);
const items = (content: string) => readNoteLines(content).map(itemText).filter((item) => item !== null);

describe('readNoteLines', () => {
  it.each(['', '\n', 'a', 'a\n', '\r\n', 'a\r\nb\nc\rd\n\n', '\uFEFF# A\r\n', '🚀\n漢'])('covers every character of %j once', (content) => {
    const lines = readNoteLines(content);
    expect(lines.map((line) => line.text + line.lineEnd).join('')).toBe(content);
    expect(lines.map((line) => content.slice(line.start, line.end)).join('')).toBe(content);
  });

  it('reads a file of fences in time that grows with its length', () => {
    const started = performance.now();
    readNoteLines('```\n'.repeat(200_000));
    readNoteLines('```sh\n'.repeat(200_000));
    readNoteLines(`${' '.repeat(200_000)}\n`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('sections and items', () => {
  it('reads headings and bullets as the list shows them', () => {
    const content = '\uFEFF## First\n- **bold** and `code`\n* star\n12. twelfth\n  - nested\n\n   ##   Spaced  \n### Small\n#Tag\n##None\n## \n';
    expect(titles(content)).toEqual(['First', 'Spaced']);
    expect(items(content)).toEqual(['bold and code', 'star', 'twelfth', 'nested']);
  });

  it.each([
    ['a block of backticks', '```sh\n## no\n- no\n```\n'],
    ['a block of tildes', '~~~\n## no\n```\n- no\n~~~\n'],
    ['a longer fence around a shorter one', '````md\n```\n## no\n```\n- no\n````\n'],
    ['a block in a list item', '- yes\n\n  ```sh\n  ## no\n  ```\n'],
    ['a block that starts on the line of its bullet', '- yes\n- ```sh\n  ## no\n  - no\n  ```\n'],
    ['a block deep in a numbered list', '1. yes\n    ```yaml\n    - no\n    ```\n'],
    ['Windows line ends', '```sh\r\n## no\r\n- no\r\n```\r\n'],
    ['a line indented as code', '    ## no\n\t## no\n'],
  ])('takes nothing from %s', (_name, block) => {
    const content = `## A\n${block}- after\n## B\n`;
    expect(titles(content)).toEqual(['A', 'B']);
    expect(items(content)).toEqual([...(block.includes('yes') ? ['yes'] : []), 'after']);
  });

  it.each([
    ['a fence that nothing closes', '```sh\n- one\n'],
    ['a fence whose closing one is too short', '````\n- one\n```\n'],
    ['a fence closed by the other kind', '```\n- one\n~~~\n'],
    ['code within a line', '```js```\n- one\n'],
  ])('does not lose the rest of the file to %s', (_name, block) => {
    const content = `## A\n${block}\n## B\n- two\n`;
    expect(titles(content)).toEqual(['A', 'B']);
    expect(items(content)).toEqual(['one', 'two']);
    expect(deleteSection(content, 'A')).toBe('## B\n- two\n');
  });
});

describe('deleteItem and deleteSection', () => {
  it('answer null when there is nothing by that name', () => {
    expect(deleteItem('## A\n- one\n', 'two')).toBeNull();
    expect(deleteItem('## A\n- one\n## B\n', 'one', 'B')).toBeNull();
    expect(deleteSection('## A\n- one\n', 'one')).toBeNull();
    expect(deleteSection('', 'A')).toBeNull();
  });

  it('take the last line of a file without a line end, and leave the line before as it is', () => {
    expect(deleteItem('- one\r\n- two', 'two')).toBe('- one\r\n');
    expect(deleteSection('## A\n\n\n## B', 'B')).toBe('## A\n\n\n');
  });
});

describe('appendItem', () => {
  it.each([
    ['after the last line of the section', '## A\n- one\n\n\n## B\n', '## A\n- one\n- new\n\n\n## B\n'],
    ['into an empty section', '## A\n\n## B\n', '## A\n- new\n\n## B\n'],
    ['whatever the case of its name', '## a\n- one\n', '## a\n- one\n- new\n'],
    ['into the first of two sections with the name', '## A\n- one\n## A\n- two\n', '## A\n- one\n- new\n## A\n- two\n'],
    ['past a code block with a heading in it', '## A\n```\n## A\n```\n- one\n', '## A\n```\n## A\n```\n- one\n- new\n'],
    ['with the line end of the line before it', '## A\r\n- one\r\n- two\n## B\r\n', '## A\r\n- one\r\n- two\n- new\n## B\r\n'],
    ['with the line end of the line before it, the other way round', '## A\n- one\n- two\r\n## B\n', '## A\n- one\n- two\r\n- new\r\n## B\n'],
    ['at the end of a file without a last line end', '## A\r\n- one', '## A\r\n- one\r\n- new'],
    ['into a file that is one line', '## A', '## A\n- new'],
    ['into a new section', '# M\r\n\r\n## B\r\n- one\r\n', '# M\r\n\r\n## B\r\n- one\r\n\r\n## A\r\n- new\r\n'],
    ['into a new section of a file without a last line end', '## B\r\n- one', '## B\r\n- one\r\n\r\n## A\r\n- new\r\n'],
    ['into a new section when the name stands only in code', '```\n## A\n```\n', '```\n## A\n```\n\n## A\n- new\n'],
    ['into an empty file', '', '## A\n- new\n'],
  ])('adds a line %s', (_name, before, after) => {
    expect(appendItem(before, 'new', 'A')).toBe(after);
  });
});

describe('replaceRange', () => {
  it('counts UTF-16 units, as the text in a browser does', () => {
    const text = '- 🚀 漢 e\u0301\n- two\n';
    expect(replaceRange(text, { at: text.indexOf('two'), baseContent: 'two', content: '2' })).toEqual({ ok: true, text: '- 🚀 漢 e\u0301\n- 2\n' });
  });

  it.each([
    ['another text at that place', 0, '- two'],
    ['the text one place further', 1, '- one'],
    ['a place behind the end', 99, '- one'],
    ['a range that is longer than the file', 0, '- one\n- two\n- three'],
    ['another line end', 0, '- one\r\n'],
  ])('refuses %s', (_name, at, baseContent) => {
    expect(replaceRange('- one\n- two\n', { at, baseContent, content: 'x' })).toEqual({
      ok: false, status: 409, error: 'The text changed since you read it',
    });
  });

  it('takes an empty base only for an empty file', () => {
    expect(replaceRange('', { at: 0, baseContent: '', content: '- one\n' })).toEqual({ ok: true, text: '- one\n' });
    expect(replaceRange('', { at: 1, baseContent: '', content: '- one\n' })).toMatchObject({ status: 400 });
    expect(replaceRange('- one\n', { at: 6, baseContent: '', content: '- two\n' })).toMatchObject({ status: 400 });
  });

  it.each([
    ['ends within a character', 0, '- \ud83d', '- '],
    ['starts within a character', 3, '\ude80', ''],
    ['brings half of one', 0, '- ', '- \ud83d'],
  ])('refuses a range that %s', (_name, at, baseContent, content) => {
    expect(replaceRange('- 🚀\n', { at, baseContent, content })).toMatchObject({ ok: false, status: 400 });
  });
});
