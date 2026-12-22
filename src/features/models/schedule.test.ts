import { describe, expect, it } from 'vitest';
import { scheduleWords } from './schedule';

const cron = (expr: string, tz = 'Europe/Istanbul') => scheduleWords({ kind: 'cron', expr, tz }, null, 'Europe/Istanbul');
const every = (minutes: number) => scheduleWords({ kind: 'every', everyMs: minutes * 60_000 });

describe('scheduleWords', () => {
  it('reads intervals', () => {
    expect([0.5, 10, 60, 120, 1440, 4320, 90].map(every)).toEqual(['every 30 s', 'every 10 min', 'hourly', 'every 2 h', 'daily', 'every 3 days', 'every 90 min']);
  });

  it('reads the usual cron expressions', () => {
    expect(cron('45 2 * * *')).toBe('daily 02:45');
    expect(cron('45 7,12,18 * * *')).toBe('daily 07:45, 12:45, 18:45');
    expect(cron('30 17 * * 0')).toBe('Sun 17:30');
    expect(cron('0 9 * * 1-5')).toBe('Mon to Fri 09:00');
    expect(cron('0 9 * * 2,7')).toBe('Tue, Sun 09:00');
    expect(cron('*/15 * * * *')).toBe('every 15 min');
    expect(cron('5 * * * *')).toBe('hourly');
    expect(cron('0 */6 * * *')).toBe('every 6 h');
    expect(cron('* * * * *')).toBe('every 1 min');
  });

  it('shows an expression it cannot put in words as it is', () => {
    expect(cron('0 9 1 * *')).toBe('0 9 1 * *');
    expect(cron('0 9 * * mon')).toBe('0 9 * * mon');
    expect(cron('0 0 9 * * *')).toBe('0 0 9 * * *');
    // Steps start again with the hour and the day: these run at :00 and :45, and at 20:00 and 00:00.
    expect(cron('*/45 * * * *')).toBe('*/45 * * * *');
    expect(cron('0 */5 * * *')).toBe('0 */5 * * *');
  });

  it('names the time zone only when it is another one and a clock time is shown', () => {
    expect(cron('0 9 * * *', 'America/New_York')).toBe('daily 09:00, New York');
    expect(cron('*/15 * * * *', 'America/New_York')).toBe('every 15 min');
    expect(scheduleWords({ kind: 'cron', expr: '0 9 * * *' }, null, 'Europe/Istanbul')).toBe('daily 09:00');
  });

  it('says that a cron without a time zone goes by the gateway\'s clock when that is another one', () => {
    const nextAt = (iso: string, expr = '30 8,20 * * *') => scheduleWords({ kind: 'cron', expr }, Date.parse(iso), 'Europe/Istanbul');
    expect(nextAt('2026-12-22T05:30:00Z')).toBe('daily 08:30, 20:30');
    expect(nextAt('2026-12-22T17:34:00Z')).toBe('daily 08:30, 20:30');
    expect(nextAt('2026-12-22T08:30:00Z')).toBe('daily 08:30, 20:30, gateway time');
    expect(nextAt('2026-12-22T08:30:00Z', '*/10 * * * *')).toBe('every 10 min');
  });

  it('gives a single run its date', () => {
    expect(scheduleWords({ kind: 'at', at: '2026-12-10T10:05:00.000Z' }, null, 'Europe/Istanbul')).toBe('once, 10 Dec 13:05');
    expect(scheduleWords({ kind: 'at' })).toBe('once');
    expect(scheduleWords(null)).toBe('');
  });
});
