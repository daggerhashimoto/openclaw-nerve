import { describe, expect, it } from 'vitest';
import { capitalized, countOf, countsInWords, joinWords, namesAndMore, numberWord, timesWord } from './lists';

describe('counts in sentences', () => {
  it('writes numbers out up to twelve', () => {
    expect([1, 2, 9, 12, 13, 40].map(numberWord)).toEqual(['one', 'two', 'nine', 'twelve', '13', '40']);
    expect(capitalized(numberWord(9))).toBe('Nine');
  });

  it('puts the noun in the right number', () => {
    expect(countOf(1, 'thing')).toBe('one thing');
    expect(countOf(6, 'file')).toBe('six files');
    expect(countOf(0, 'skill')).toBe('no skills');
    expect(countOf(3, 'reply', 'replies')).toBe('three replies');
  });

  it('says how often', () => {
    expect([1, 2, 3, 14].map(timesWord)).toEqual(['once', 'twice', '3 times', '14 times']);
  });

  it('counts what needs something, and leaves out what does not', () => {
    expect(countsInWords([[1, 'to review'], [1, 'to answer']])).toBe('One to review, one to answer');
    expect(countsInWords([[0, 'to review'], [3, 'to answer']])).toBe('Three to answer');
    expect(countsInWords([[14, 'to review'], [2, 'to answer']])).toBe('14 to review, two to answer');
    expect(countsInWords([[0, 'to review']])).toBe('');
  });
});

describe('lists of names', () => {
  it('joins them with an and', () => {
    expect([[], ['Mon'], ['Mon', 'Wed'], ['Mon', 'Wed', 'Fri']].map(joinWords)).toEqual(['', 'Mon', 'Mon and Wed', 'Mon, Wed and Fri']);
  });

  it('names the first and counts the rest', () => {
    expect(namesAndMore(['Ada', 'Bo', 'Cem'])).toBe('Ada and 2 more');
    expect(namesAndMore(['mail', 'maps', 'music', 'a', 'b', 'c', 'd', 'e'], 3)).toBe('mail, maps, music and 5 more');
    expect(namesAndMore(['Ada', 'Bo', 'Cem'], 2)).toBe('Ada, Bo and one more');
    expect(namesAndMore(['Ada'])).toBe('Ada');
    expect(namesAndMore(['Ada', 'Bo'], 2)).toBe('Ada and Bo');
    expect(namesAndMore([])).toBe('');
  });
});
