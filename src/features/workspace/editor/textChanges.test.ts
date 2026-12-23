import { describe, expect, it } from 'vitest';
import { placeIn, textChanges, type TextChange } from './textChanges';

function apply(text: string, changes: TextChange[]): string {
  return [...changes].reverse().reduce((now, { from, to, insert }) => now.slice(0, from) + insert + now.slice(to), text);
}

describe('textChanges', () => {
  it.each([
    ['a\nb\nc\n', 'a\nB\nc\n'],
    ['a\nb\nc\n', 'a\nb\nc\nd\n'],
    ['a\nb\nc', 'a\nb\nc\nd'],
    ['a\nb\nc', 'a\nb'],
    ['a\nb\nc', 'b\nc'],
    ['a\nb\nc', ''],
    ['', 'a\nb'],
    ['a', 'a\n'],
    ['a\n', 'a'],
    ['x\na\nb', 'a\nb\ny'],
  ])('turns %j into %j', (before, after) => {
    expect(apply(before, textChanges(before, after))).toBe(after);
  });

  it('leaves the lines alone that are the same', () => {
    expect(textChanges('one\ntwo\nthree\n', 'one\n2\nthree\n')).toEqual([{ from: 4, to: 8, insert: '2\n' }]);
    expect(textChanges('same', 'same')).toEqual([]);
  });

  it('gets every text of a few lines into every other one', () => {
    const texts: string[] = [''];
    for (const a of ['a', 'b', '']) for (const b of ['a', 'c', '']) for (const c of ['a', 'b']) texts.push([a, b, c].join('\n'), [a, b].join('\n'));
    for (const before of texts) for (const after of texts) expect(apply(before, textChanges(before, after))).toBe(after);
  });
});

describe('placeIn', () => {
  const before = '# Soul\n\n## Work\n\n- one\n\n## Sound\n\nShort.\n';
  const at = (text: string, line: string) => text.indexOf(line);

  it('finds the same line after lines were added, taken out and changed above it', () => {
    const more = before.replace('- one\n', '- one\n- two\n- three\n');
    expect(placeIn(before, more, at(before, '## Sound'))).toBe(at(more, '## Sound'));
    const fewer = before.replace('## Work\n\n- one\n\n', '');
    expect(placeIn(before, fewer, at(before, '## Sound'))).toBe(at(fewer, '## Sound'));
    const other = before.replace('- one', '- another one');
    expect(placeIn(before, other, at(before, '## Sound'))).toBe(at(other, '## Sound'));
  });

  it('takes the line that stands in its place when it is gone or reads differently', () => {
    const renamed = before.replace('## Sound', '## Voice');
    expect(placeIn(before, renamed, at(before, '## Sound'))).toBe(at(renamed, '## Voice'));
    expect(placeIn(before, '# Soul\n', at(before, 'Short.'))).toBeLessThanOrEqual('# Soul\n'.length);
    expect(placeIn(before, '', at(before, 'Short.'))).toBe(0);
  });
});
