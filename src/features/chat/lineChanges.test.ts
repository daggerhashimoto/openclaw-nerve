import { describe, expect, it } from 'vitest';
import { changesBetween, foldUnchanged } from './lineChanges';

const drawn = (before: string, after: string) => changesBetween(before, after).map(({ kind, text }) => `${{ same: ' ', added: '+', removed: '-' }[kind]}${text}`);

describe('changesBetween', () => {
  it('stands what went above what came', () => {
    expect(drawn('a\nb\nc', 'a\nx\ny\nc')).toEqual([' a', '-b', '+x', '+y', ' c']);
  });

  it('knows a new text and a deleted one', () => {
    expect(drawn('', 'a\nb')).toEqual(['+a', '+b']);
    expect(drawn('a', '')).toEqual(['-a']);
    expect(drawn('a\n', 'a')).toEqual([' a', '-']);
  });
});

describe('foldUnchanged', () => {
  it('keeps three lines around a change and folds the rest', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const rows = foldUnchanged(changesBetween(before, before.replace('l10', 'x')));
    expect(rows.map((row) => (row.kind === 'skipped' ? row.lines.length : row.text))).toEqual([7, 'l7', 'l8', 'l9', 'l10', 'x', 'l11', 'l12', 'l13', 6]);
  });

  it('does not fold two lines', () => {
    const rows = foldUnchanged(changesBetween('a\nb\nc\nd\ne\nf', 'a\nb\nc\nd\ne\nx'));
    expect(rows.every((row) => row.kind !== 'skipped')).toBe(true);
  });
});
