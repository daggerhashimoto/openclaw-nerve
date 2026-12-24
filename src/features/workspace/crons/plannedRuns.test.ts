import { expect, it } from 'vitest';
import { normalizeCronJob } from '../hooks/useCrons';
import { byMinute, plannedRuns } from './plannedRuns';

const utc = (time: string) => Date.parse(`2026-11-23T${time}Z`);
const NOW = utc('10:26:00');
const DAY_END = utc('23:59:59');
const job = (schedule: Record<string, unknown>, nextRunAtMs: number, enabled = true) => normalizeCronJob({ id: 'a', enabled, schedule, payload: { kind: 'agentTurn' }, state: { nextRunAtMs } });
const times = (runs: number[]) => runs.map((run) => new Date(run).toISOString().slice(11, 19));

it('goes on from the next run of the gateway, also within the minute of the clock', () => {
  // The clock says 10:26:00, and the list came at 10:26:15
  const often = job({ kind: 'every', everyMs: 45_000 }, utc('10:27:00'));
  expect(times(plannedRuns(often, NOW, 'UTC', NOW, DAY_END, 3))).toEqual(['10:27:00', '10:27:45', '10:28:30']);
  expect(times(byMinute(plannedRuns(often, NOW, 'UTC', NOW, DAY_END, 3)))).toEqual(['10:27:00', '10:28:30']);
});

it('leaves the other marks away when the gateway plans something else', () => {
  expect(times(plannedRuns(job({ kind: 'cron', expr: '0 9,16 * * *' }, utc('12:00:00')), NOW, 'UTC', NOW, DAY_END))).toEqual(['12:00:00']);
  // Nor is anything worked out while the server's zone is not known
  expect(times(plannedRuns(job({ kind: 'cron', expr: '0 * * * *' }, utc('11:00:00')), NOW, undefined, NOW, DAY_END))).toEqual(['11:00:00']);
});

it('plans nothing for a cron that is off or has no next run', () => {
  expect(plannedRuns(job({ kind: 'every', everyMs: 60_000 }, utc('10:27:00'), false), NOW, 'UTC', NOW, DAY_END)).toEqual([]);
  expect(plannedRuns({ ...job({ kind: 'every', everyMs: 60_000 }, 0), nextRun: undefined }, NOW, 'UTC', NOW, DAY_END)).toEqual([]);
});
