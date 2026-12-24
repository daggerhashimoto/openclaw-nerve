import { describe, expect, it } from 'vitest';
import { readExpression, runsOnDay } from './cronExpression';

function cronOf(expr: string) {
  const { cron, problem } = readExpression(expr);
  if (!cron) throw new Error(`${expr}: ${problem}`);
  return cron;
}

/** The dates of November 2026 on which an expression runs. The 1st is a Sunday, the 30th a Monday. */
function november(expr: string): number[] {
  const cron = cronOf(expr);
  return Array.from({ length: 30 }, (_, i) => i + 1).filter((date) => runsOnDay(cron, 2026, 11, date));
}

describe('readExpression', () => {
  it('reads five parts and names them', () => {
    const { parts, cron, problem, blocks } = readExpression(' 0  8 * * 1-5 ');
    expect(parts.map((part) => [part.name, part.text])).toEqual([
      ['minute', '0'], ['hour', '8'], ['date', '*'], ['month', '*'], ['weekday', '1-5'],
    ]);
    expect(problem).toBeNull();
    expect(blocks).toBe(false);
    expect(cron).toMatchObject({ seconds: [0], minutes: [0], hours: [8], years: null, dayRule: 'weekday' });
  });

  it('reads lists, ranges and steps', () => {
    expect(cronOf('*/20 9-17/4 * * *')).toMatchObject({ minutes: [0, 20, 40], hours: [9, 13, 17] });
    expect(cronOf('5,1-3 0 */10 */6 *')).toMatchObject({ minutes: [1, 2, 3, 5], dates: [1, 11, 21, 31], months: [1, 7] });
  });

  it('reads six parts with the seconds first, and seven with the year last', () => {
    expect(cronOf('30 0 12 * * *')).toMatchObject({ seconds: [30], minutes: [0], hours: [12] });
    const yearly = cronOf('0 30 2 14 3 * 2027');
    expect(yearly.years).toEqual([2027]);
    expect(runsOnDay(yearly, 2027, 3, 14)).toBe(true);
    expect(runsOnDay(yearly, 2028, 3, 14)).toBe(false);
  });

  it('reads the names of months and days in any case', () => {
    expect(cronOf('0 9 * JAN,dec *').months).toEqual([1, 12]);
    expect(november('0 9 * * Mon,WED')).toEqual([2, 4, 9, 11, 16, 18, 23, 25, 30]);
    expect(november('0 9 * * fri-sun')).toEqual(november('0 9 * * 5-7'));
  });

  it('takes 0 and 7 for Sunday', () => {
    expect(november('0 9 * * 0')).toEqual([1, 8, 15, 22, 29]);
    expect(november('0 9 * * 7')).toEqual(november('0 9 * * 0'));
  });

  it.each([
    ['@hourly', '0 * * * *'], ['@daily', '0 0 * * *'], ['@midnight', '0 0 * * *'], ['@weekly', '0 0 * * 0'],
    ['@Monthly', '0 0 1 * *'], ['@yearly', '0 0 1 1 *'], ['@annually', '0 0 1 1 *'],
  ])('reads %s as %s', (name, meaning) => {
    expect(cronOf(name)).toEqual(cronOf(meaning));
  });

  it('counts either one when both a date and a weekday are set, and both with a plus', () => {
    expect(november('0 9 13 * 5')).toEqual([6, 13, 20, 27]);
    expect(november('0 9 1 * 1')).toEqual([1, 2, 9, 16, 23, 30]);
    expect(november('0 9 13-19 * +5')).toEqual([13]);
  });

  it('gives the choice of the day away with a star, but not with a question mark or a step', () => {
    expect(november('0 9 * * 1')).toHaveLength(5);
    // The gateway really runs these every day.
    expect(november('0 9 ? * 1')).toHaveLength(30);
    expect(november('0 9 */1 * 1')).toHaveLength(30);
  });

  it('reads the last day, the last working day and the nearest one', () => {
    expect(november('0 9 L * *')).toEqual([30]);
    expect(november('0 9 LW * *')).toEqual([30]);
    expect(runsOnDay(cronOf('0 9 LW * *'), 2027, 1, 29)).toBe(true);
    expect(november('0 9 15W * *')).toEqual([16]);
    expect(november('0 9 1W * *')).toEqual([2]);
    expect(november('0 9 14w * *')).toEqual([13]);
  });

  it('reads the nth and the last weekday of a month', () => {
    expect(november('0 9 * * 1#2')).toEqual([9]);
    expect(november('0 9 * * fri#1,1')).toEqual([2, 6, 9, 16, 23, 30]);
    expect(november('0 9 * * 5L')).toEqual([27]);
    expect(november('0 9 * * 1#L')).toEqual([30]);
  });
});

describe('what a wrong expression is told', () => {
  it.each([
    ['0 25 * * *', '“25” does not work as the hour. Use 0 to 23.'],
    ['0 9 * *', 'It needs five parts. The weekday is missing.'],
    ['0 9 *', 'It needs five parts. The month and the weekday are missing.'],
    ['0', 'It needs five parts. The hour, the date, the month and the weekday are missing.'],
    ['', 'Type a schedule, such as 0 8 * * 1-5.'],
    ['60 9 * * *', '“60” does not work as the minute. Use 0 to 59.'],
    ['0 9 0 * *', '“0” does not work as the date. Use 1 to 31.'],
    ['0 9 * 13 *', '“13” does not work as the month. Use 1 to 12, or jan to dec.'],
    ['0 9 * * 8', '“8” does not work as the weekday. Use 0 to 7, or sun to sat.'],
    ['0 9,25 * * *', '“25” does not work as the hour. Use 0 to 23.'],
    ['0 9-25 * * *', '“9-25” does not work as the hour. Use 0 to 23.'],
    ['70 0 9 * * *', '“70” does not work as the second. Use 0 to 59.'],
  ])('stops %j', (expr, message) => {
    expect(readExpression(expr)).toMatchObject({ cron: null, problem: message, blocks: true });
  });

  // What is not plainly wrong still goes to the gateway: it has the last word.
  it.each([
    ['0 9 * * Funday', '“Funday” does not work as the weekday. Use 0 to 7, or sun to sat.'],
    ['0 9 * * fri-mon', '“fri-mon” does not work as the weekday. Write 5-7,1.'],
    ['0 22-6 * * *', '“22-6” does not work as the hour. Write 22-23,0-6.'],
    ['0 9 * * 5-0', '“5-0” does not work as the weekday. Write 5-7.'],
    ['5/15 * * * *', '“5/15” does not work as the minute. Write 5-59/15.'],
    ['/15 * * * *', '“/15” does not work as the minute. Write */15.'],
    ['*/0 * * * *', '“*/0” does not work as the minute. The step can be 1 to 60.'],
    ['0 */30 * * *', '“*/30” does not work as the hour. The step can be 1 to 24.'],
    ['1,,2 * * * *', '“1,,2” does not work as the minute. Take out the extra comma.'],
    ['0 9 * * 1#6', '“1#6” does not work as the weekday. After # comes 1 to 5, or L.'],
    ['0 9 * * +', '“+” does not work as the weekday. Take out the extra comma.'],
    ['@reboot', '“@reboot” is not a schedule Nerve knows. Use five parts, such as 0 8 * * 1-5.'],
    ['0 0 9 * * * * *', 'It has 8 parts. Five are enough.'],
  ])('flags %j and lets the gateway judge', (expr, message) => {
    expect(readExpression(expr)).toMatchObject({ cron: null, problem: message, blocks: false });
  });

  it('names the first problem, and marks every part that has one', () => {
    const { parts, problem } = readExpression('0 25 32 * *');
    expect(problem).toBe('“25” does not work as the hour. Use 0 to 23.');
    expect(parts.map((part) => part.problem !== null)).toEqual([false, true, true, false, false]);
  });

  it('marks a wrong part while others are still missing', () => {
    expect(readExpression('0 25').parts[1].problem).toBe('“25” does not work as the hour. Use 0 to 23.');
  });
});
