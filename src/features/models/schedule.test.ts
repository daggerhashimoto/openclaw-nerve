import { describe, expect, it } from 'vitest';
import { scheduleWords } from './schedule';

const cron = (expr: string, tz = 'Europe/Istanbul') => scheduleWords({ kind: 'cron', expr, tz }, null, 'Europe/Istanbul');

describe('scheduleWords', () => {
  it('says a schedule in the words of the Crons panel', () => {
    expect(scheduleWords({ kind: 'every', everyMs: 1_800_000 })).toBe('Every 30 minutes');
    expect(cron('45 2 * * *')).toBe('Every day at 02:45');
    expect(cron('0 9 * * 1-5')).toBe('Weekdays at 09:00');
    expect(cron('*/15 * * * *')).toBe('Every 15 minutes');
  });

  it('names the time zone only when it is another one and a clock time is shown', () => {
    expect(cron('0 9 * * *', 'America/New_York')).toBe('Every day at 09:00, New York time');
    expect(cron('*/15 * * * *', 'America/New_York')).toBe('Every 15 minutes');
    expect(scheduleWords({ kind: 'cron', expr: '0 9 * * *' }, null, 'Europe/Istanbul')).toBe('Every day at 09:00');
  });

  it('says that a cron without a time zone goes by the server\'s clock when that is another one', () => {
    const nextAt = (iso: string, expr = '30 8,20 * * *') => scheduleWords({ kind: 'cron', expr }, Date.parse(iso), 'Europe/Istanbul');
    expect(nextAt('2026-12-22T05:30:00Z')).toBe('Every day at 08:30 and 20:30');
    // The gateway may start a run some minutes late, to spread runs out
    expect(nextAt('2026-12-22T17:34:00Z')).toBe('Every day at 08:30 and 20:30');
    expect(nextAt('2026-12-22T08:30:00Z')).toBe('Every day at 08:30 and 20:30, server time');
    expect(nextAt('2026-12-22T08:30:00Z', '*/10 * * * *')).toBe('Every 10 minutes');
  });

  it('gives a single run its date, and nothing for what it cannot read', () => {
    expect(scheduleWords({ kind: 'at', at: '2026-12-10T10:05:00.000Z' }, null, 'Europe/Istanbul')).toMatch(/^Once, .*13:05$|10 Dec/);
    // A date without a zone is UTC to the gateway, wherever this browser stands
    expect(scheduleWords({ kind: 'at', at: '2026-12-10T10:05:00' }, null, 'Europe/Istanbul')).toBe(scheduleWords({ kind: 'at', at: '2026-12-10T10:05:00Z' }, null, 'Europe/Istanbul'));
    expect(scheduleWords({ kind: 'at' })).toBe('');
    expect(scheduleWords(null)).toBe('');
  });
});
