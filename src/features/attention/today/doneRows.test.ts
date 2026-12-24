import { describe, expect, it } from 'vitest';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { DayRow } from './buildDay';
import { afterFailure, doneRows, failureStory, runsLine } from './doneRows';

const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();
const NONE = { okRuns: 0, failedRuns: 0, skippedRuns: 0, unknownRuns: 0, manualRuns: 0 };
const JOB = { id: 'c1', name: 'Morning brief' } as CronJob;

function cronRow(id: string, when: number, cron: Partial<NonNullable<DayRow['cron']>> = {}, key = `cron:${id}`): DayRow {
  return {
    key, kind: 'cron', title: id, at: when, cronId: id,
    cron: { ...NONE, job: JOB, enabled: true, failing: false, partial: false, failedAt: [], latest: { status: 'ok', runAt: when }, ...cron },
  } as unknown as DayRow;
}

describe('what is listed as done', () => {
  it('has a cron once, newest first, and leaves out what fails or did nothing', () => {
    const done = [cronRow('failed-early', at(9), {}, 'cron:failed-early:failed'), { key: 'task:1', kind: 'task', title: 'Task', at: at(11) } as DayRow];
    const cronsOk = [
      cronRow('failed-early', at(12)), cronRow('fine', at(13)), cronRow('failing', at(14), { failing: true }),
      cronRow('skipped', at(14), { latest: { status: 'skipped' } as never }), cronRow('no-run', at(14), { latest: undefined }),
    ];
    expect(doneRows({ done, cronsOk }).map(({ title }) => title)).toEqual(['fine', 'Task', 'failed-early']);
  });
});

describe('the words for the runs of a day', () => {
  it('say how many there were and what was not fine', () => {
    expect(runsLine({ ...NONE, okRuns: 12 }, false)).toBe('12 cron runs, all fine');
    expect(runsLine({ ...NONE, okRuns: 1 }, false)).toBe('1 cron run, fine');
    expect(runsLine({ ...NONE, okRuns: 9, failedRuns: 1, skippedRuns: 2 }, false)).toBe('12 cron runs, 1 failed, 2 skipped');
    expect(runsLine({ ...NONE, okRuns: 2, unknownRuns: 1, manualRuns: 1 }, false)).toBe('4 cron runs, 1 without a result, 1 started by hand');
    expect(runsLine({ ...NONE, okRuns: 2 }, true)).toBe('2 cron runs, all fine. Not every run could be read');
  });
});

describe('a cron that failed earlier today', () => {
  const failed = (cron: Partial<NonNullable<DayRow['cron']>>) => cronRow('c1', at(9), cron, 'cron:c1:failed');

  it('says how it stands now', () => {
    expect(afterFailure(failed({ recoveredAt: at(10) }))).toBe('recovered');
    expect(afterFailure(failed({ checkedAt: at(10) }))).toBe('fine again');
    expect(afterFailure(failed({ enabled: false }))).toBe('failed, now paused');
    expect(afterFailure(cronRow('c1', at(9)))).toBeUndefined();
  });

  it('tells when it failed and when it ran well again', () => {
    expect(failureStory(failed({ failedAt: [at(9)], recoveredAt: at(10) }))).toBe('Failed at 09:00, and ran well again at 10:00.');
    expect(failureStory(failed({ failedAt: [at(9), at(9, 30)], checkedAt: at(10) }))).toBe('Failed at 09:00 and 09:30. A check at 10:00 was fine.');
    expect(failureStory(failed({ failedAt: [at(6), at(7), at(8), at(9)], enabled: false }))).toBe('Failed 4 times, last at 09:00, and is paused now.');
    expect(failureStory(failed({ failedAt: [] }))).toBeUndefined();
  });
});
