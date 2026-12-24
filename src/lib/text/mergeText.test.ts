import { describe, expect, it } from 'vitest';
import { changedLines, changeNotice, linesChanged, newWords } from './lineChanges';
import { keepLineEnds } from './lineDiff';
import { mergeTexts } from './mergeText';

const merged = (opened: string, mine: string, disk: string) => {
  const result = mergeTexts(opened, mine, disk);
  return result.clash ? null : result.text;
};

const GARDEN = ['# Garden', '', 'Water the beds twice a week.', '', '## Tools', '', '- Clean the spade.', '- Lend the ladder to Bo.', '', 'Quiet and green.', ''].join('\n');
const swap = (text: string, from: string, to: string) => text.replace(from, () => to);

describe('mergeTexts', () => {
  it('keeps both changes when they are on different lines', () => {
    const mine = swap(GARDEN, 'a week.', 'a week. Start with the herbs.');
    const disk = swap(GARDEN, 'Quiet and green.', 'Quiet, green and cool.');
    expect(merged(GARDEN, mine, disk)).toBe(swap(mine, 'Quiet and green.', 'Quiet, green and cool.'));
  });

  it('takes changes on lines next to each other', () => {
    expect(merged('a\nb\nc', 'A\nb\nc', 'a\nB\nc')).toBe('A\nB\nc');
  });

  it('puts in lines that one side added and takes out lines that the other removed', () => {
    expect(merged('a\nb\nc\nd\n', 'a\nnew\nb\nc\nd\n', 'a\nb\nd\n')).toBe('a\nnew\nb\nd\n');
    expect(merged('a\nb\nc', 'a\nb\nnew\nc', 'a\nB\nc')).toBe('a\nB\nnew\nc');
    expect(merged('a\nb\nc', 'a\nc', 'a\nb\nnew\nc')).toBe('a\nnew\nc');
  });

  it.each([
    ['the same line changed in two ways', 'a\nb\nc', 'a\nB\nc', 'a\nbb\nc'],
    ['a changed line that was removed', 'a\nb\nc', 'a\nB\nc', 'a\nc'],
    ['two lines added at the same place', 'a\nb', 'a\nmine\nb', 'a\ndisk\nb'],
    ['a line added inside a stretch that was rewritten', 'a\nb\nc\nd', 'a\nb\nnew\nc\nd', 'a\nX\nY\nd'],
    ['two texts written into an empty file', '', 'mine', 'disk'],
  ])('does not merge %s', (_, opened, mine, disk) => {
    expect(mergeTexts(opened, mine, disk).clash).toBe(true);
    expect(mergeTexts(opened, disk, mine).clash).toBe(true);
  });

  it('takes a change that both made once', () => {
    expect(merged('a\nb\nc\nd', 'a\nB\nmore\nc\nD', 'a\nB\nmore\nc\nd')).toBe('a\nB\nmore\nc\nD');
    expect(merged('a\nb\nc', 'a\nnew\nb\nc', 'a\nnew\nb\nC')).toBe('a\nnew\nb\nC');
    expect(merged('a\r\nb\r\nc\r\nd', 'a\r\nc\r\nD', 'a\r\nc\nd')).toBe('a\r\nc\nD');
  });

  it('keeps Windows line ends, and the ones that were converted', () => {
    expect(merged('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nC\r\nd\r\n')).toBe('A\r\nb\r\nC\r\nd\r\n');
    expect(merged('a\r\nb\r\n', 'A\r\nb\r\n', 'a\nb\n')).toBe('A\r\nb\n');
  });

  it('keeps a missing line break at the end missing', () => {
    expect(merged('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toBe('A\nb\nC');
    expect(merged('a\nb', 'A\nb', 'a\nb\nc')).toBe('A\nb\nc');
    expect(merged('a\r\nb\r\nc', 'a\r\nb', 'A\r\nb\r\nc')).toBe('A\r\nb');
    expect(merged('a\nb', 'A\nb', 'a\nb\n')).toBe('A\nb\n');
  });

  it('says which lines on disk met a change', () => {
    const result = mergeTexts('a\nb\nc\nd', 'a\nB\nc\nd', 'a\nbb\nc\nD');
    expect(result).toEqual({ clash: true, disk: [{ from: 1, fromEnd: 2, to: 1, toEnd: 2 }] });
  });
});

describe('merging any three texts', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];

  /** A few edits to a list of lines, each with a line end of its own now and then. */
  function edited(lines: string[], name: string): string[] {
    const out = [...lines];
    for (let i = 0; i < 1 + random() * 3; i++) {
      const at = Math.floor(random() * (out.length + 1));
      const change = random();
      if (change < 0.4) out.splice(at, 0, random() < 0.3 ? pick(['', 'same']) : `${name}${i}`);
      else if (change < 0.7) out.splice(at, 1);
      else out.splice(at, 1, `${name}${i}`);
    }
    return out;
  }
  const cases = Array.from({ length: 3000 }, (_, n) => {
    const end = pick(['\n', '\r\n']);
    // Every other text has lines that come up more than once.
    const base = Array.from({ length: Math.floor(random() * 9) }, (_, i) => (n % 2 ? pick(['', 'same', `line ${i}`]) : `line ${i}`));
    const text = (lines: string[]) => lines.join(end) + pick(['', end]);
    return { distinct: n % 2 === 0, opened: text(base), mine: text(edited(base, 'mine')), disk: text(edited(base, 'disk')) };
  });

  it('gives the other side when one did not change', () => {
    for (const { opened, mine } of cases) {
      expect(merged(opened, opened, mine)).toBe(mine);
      expect(merged(opened, mine, opened)).toBe(mine);
      expect(merged(opened, mine, mine)).toBe(mine);
    }
  });

  it('gives the same text whichever side comes first', () => {
    let merges = 0;
    for (const { opened, mine, disk } of cases) {
      const one = merged(opened, mine, disk);
      expect(merged(opened, disk, mine)).toBe(one);
      if (one !== null) merges++;
    }
    expect(merges).toBeGreaterThan(300);
  });

  it('never drops a line that neither side removed, nor one that a side added', () => {
    const linesOf = (text: string) => text.split(/\r?\n/);
    for (const { distinct, opened, mine, disk } of cases) {
      const text = merged(opened, mine, disk);
      if (text === null) continue;
      const kept = linesOf(text);
      const [base, a, b] = [opened, mine, disk].map(linesOf);
      // Of a line that comes up twice, each side may have removed another one. For the others it is plain.
      const once = (line: string) => base.indexOf(line) === base.lastIndexOf(line);
      for (const line of base) if (once(line) && a.includes(line) && b.includes(line)) expect(kept).toContain(line);
      for (const line of [...a, ...b]) if (!base.includes(line)) expect(kept).toContain(line);
      if (!distinct) continue;
      // With distinct lines it is also plain what has to be gone.
      for (const line of base) if (line !== '' && !(a.includes(line) && b.includes(line))) expect(kept).not.toContain(line);
    }
  });
});

describe('keepLineEnds', () => {
  it('gives an edited text the line ends it was opened with', () => {
    expect(keepLineEnds('a\r\nb\r\nc\r\n', 'a\nB\nc\nd\n')).toBe('a\r\nB\r\nc\r\nd\r\n');
    expect(keepLineEnds('a\r\nb', 'new\na\nb\nc')).toBe('new\r\na\r\nb\r\nc');
  });

  it('changes nothing else in a file with both kinds', () => {
    const opened = 'a\r\nb\nc\r\nd\n';
    expect(keepLineEnds(opened, 'a\nb\nc\nd\n')).toBe(opened);
    expect(keepLineEnds(opened, 'a\nB\nc\nd\n')).toBe('a\r\nB\nc\r\nd\n');
  });

  it('leaves a text without Windows line ends alone', () => {
    expect(keepLineEnds('a\nb', 'a\nc')).toBe('a\nc');
    expect(keepLineEnds('1\r2\r3\nb', '1\r2\r3\nc')).toBe('1\r2\r3\nc');
  });

  it('keeps a carriage return that ends no line where it was', () => {
    // An editor shows this text as `a\r`, `b\rc` and `d`
    const opened = 'a\r\r\nb\rc\r\nd\r\n';
    const edited = 'a\r\nb\rc\nd\n';
    expect(keepLineEnds(opened, edited)).toBe(opened);
    expect(keepLineEnds(opened, edited.replace('d', 'D'))).toBe('a\r\r\nb\rc\r\nD\r\n');
    expect(keepLineEnds(opened, edited.replace('a\r', 'a'))).toBe('a\r\nb\rc\r\nd\r\n');
  });
});

describe('changedLines', () => {
  it('marks and counts the lines that differ from the opened text', () => {
    const now = 'You\n\nKeep the week.\n- one\n- three\n- four';
    expect(changedLines('You\n\nKeep it.\n- one\n- two', now)).toEqual({ lines: [3, 5, 6], gaps: [], count: 3 });
  });

  it('counts lines that were taken out, and says where', () => {
    expect(changedLines('a\nb\nc\nd', 'a\nd')).toEqual({ lines: [], gaps: [1], count: 2 });
    expect(changedLines('a\nb', 'b')).toEqual({ lines: [], gaps: [0], count: 1 });
  });

  it('finds nothing in the same text, whatever its line ends', () => {
    expect(changedLines('a\r\nb\r\n', 'a\nb\n')).toEqual({ lines: [], gaps: [], count: 0 });
  });

  it('says it in words', () => {
    expect([0, 1, 3].map(linesChanged)).toEqual(['', '1 line changed', '3 lines changed']);
  });

  it('stays quick with two long texts that share nothing', () => {
    const long = (word: string) => Array.from({ length: 20_000 }, (_, i) => `${word} ${i}`).join('\n');
    const started = performance.now();
    expect(changedLines(long('old'), long('new')).count).toBe(20_000);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('newWords', () => {
  const shown = (before: string, after: string) => newWords(before, after).map((part) => (part.isNew ? `[${part.text}]` : part.text)).join('');

  it('lights the new words, with the small ones between them', () => {
    expect(shown('Quiet and green. No noise at night.', 'Quiet, green and cool. No noise at night.')).toBe('Quiet, [green and cool]. No noise at night.');
  });

  it.each([
    ['The soup serves 4 people', 'The soup serves 6 people', 'The soup serves [6] people'],
    ['Closed on Fridays', 'Closed on Fridays, never on Mondays', 'Closed on Fridays, [never on Mondays]'],
    ['one two three', 'one three', 'one three'],
    ['a (b)', 'a (b).', 'a (b)[.]'],
    ['', 'All new', '[All new]'],
    ['Çalışma günü pazartesi', 'Çalışma günü salı', 'Çalışma günü [salı]'],
  ])('from %j to %j', (before, after, expected) => {
    expect(shown(before, after)).toBe(expected);
    expect(newWords(before, after).map((part) => part.text).join('')).toBe(after);
  });
});

describe('changeNotice', () => {
  it('lists the line that changed on disk with its number', () => {
    const disk = swap(GARDEN, 'Quiet and green.', 'Quiet, green and cool.');
    expect(changeNotice(GARDEN, swap(GARDEN, 'twice', 'once'), disk)).toEqual({
      clash: false, more: 0,
      lines: [{ number: 10, removed: false, parts: [{ text: 'Quiet, ', isNew: false }, { text: 'green and cool', isNew: true }, { text: '.', isNew: false }] }],
    });
  });

  it('shows the line both touched first, and counts what it leaves out', () => {
    const opened = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    const disk = opened.map((line, i) => (i % 2 ? `${line} more` : line));
    const mine = opened.map((line, i) => (i === 11 ? 'mine' : line));
    const notice = changeNotice(opened.join('\n'), mine.join('\n'), disk.join('\n'));
    expect(notice.clash).toBe(true);
    expect(notice.lines.map((line) => line.number)).toEqual([2, 4, 6, 12]);
    expect(notice.more).toBe(2);
  });

  it('shows a line that was taken out as it was, and an added one beside the right old one', () => {
    expect(changeNotice('a\nold words\nc', 'a\nold words\nC', 'a\nc').lines).toEqual([{ number: 2, removed: true, parts: [{ text: 'old words', isNew: false }] }]);
    const added = changeNotice('The bins go out on Fridays', 'x', 'Rent is due in May\nThe bins go out on Mondays');
    expect(added.lines.map((line) => line.parts.filter((part) => part.isNew).map((part) => part.text))).toEqual([['Rent is due in May'], ['Mondays']]);
  });
});
