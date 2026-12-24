import { describe, expect, it } from 'vitest';
import { placeForCard, splitBlocks } from './markdownBlocks';

describe('splitBlocks', () => {
  it('cuts between paragraphs', () => {
    expect(splitBlocks('one\ntwo\n\nthree\n')).toEqual(['one\ntwo', 'three']);
  });

  it('keeps a fence whole, open or closed', () => {
    expect(splitBlocks('a\n\n```ts\nx\n\ny\n```\n\nb')).toEqual(['a', '```ts\nx\n\ny\n```', 'b']);
    expect(splitBlocks('a\n\n```ts\nx\n\ny')).toEqual(['a', '```ts\nx\n\ny']);
    expect(splitBlocks('````md\n```\n\n````\n\nb')).toEqual(['````md\n```\n\n````', 'b']);
  });

  it('keeps the points of a loose list and what is indented under them together', () => {
    expect(splitBlocks('1. a\n\n   more\n\n2. b\n\nend')).toEqual(['1. a\n\n   more\n\n2. b', 'end']);
  });

  it('keeps a formula and a disclosure whole', () => {
    expect(splitBlocks('$$\na\n\nb\n$$\n\nc')).toEqual(['$$\na\n\nb\n$$', 'c']);
    expect(splitBlocks('<details>\n<summary>x</summary>\n\ny\n\n</details>\n\nz')).toEqual(['<details>\n<summary>x</summary>\n\ny\n\n</details>', 'z']);
  });

  it('loses no word', () => {
    const text = 'a\n\n- b\n- c\n\n> d\n\n| e |\n| - |\n\n# f';
    expect(splitBlocks(text).join('\n\n')).toBe(text);
    expect(splitBlocks(' \n\n')).toEqual([]);
  });
});

describe('placeForCard', () => {
  it('puts the card after the words that lead to it', () => {
    expect(placeForCard(['It has started:', 'The draft is ready.'], 'Ada')).toBe(1);
    expect(placeForCard(['Two things:', '- a\n- b', 'Ada has it.', 'Bye.'], 'Ada')).toBe(3);
    expect(placeForCard(['Fine.', 'Bye.'], 'Ada')).toBe(2);
  });
});
