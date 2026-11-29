import { describe, expect, it } from 'vitest';
import type { AgentLine } from '../buildAgents';
import type { BoardEntry, Lane } from '../buildBoard';
import type { AttentionItem } from '../types';
import { buildFacade, cellWords, HOUR_MS, type AgentActivity, type FacadeInput } from './buildFacade';

const DAY = new Date(2026, 10, 28, 0, 0).getTime();
const at = (hour: number, minute = 0) => DAY + hour * HOUR_MS + minute * 60_000;
const NOW = at(15, 20);

function line(agentId: string, state: AgentLine['state'] = 'idle'): AgentLine {
  return { agentId, name: agentId[0].toUpperCase() + agentId.slice(1), open: { type: 'session', key: `agent:${agentId}:main` }, state, more: 0 };
}

function hours(map: Record<number, number>): number[] {
  return Array.from({ length: 24 }, (_, hour) => map[hour] ?? 0);
}

function entry(lane: Lane, agentId: string | undefined, when: number, key = `${lane}:${agentId}:${when}`): BoardEntry {
  return { key, lane, item: { key } as AttentionItem, agentId, at: when };
}

function build(overrides: Partial<FacadeInput> = {}) {
  return buildFacade({
    now: NOW,
    dayStart: DAY,
    lastLook: null,
    activity: [],
    entries: [],
    agents: [line('linus'), line('kim')],
    counts: { failing: 0, waiting: 0 },
    span: 'desk',
    ...overrides,
  });
}

function states(facade: ReturnType<typeof buildFacade>, agentId: string) {
  const row = facade.rows.find((candidate) => candidate.agentId === agentId)!;
  return Object.fromEntries(row.cells.map((cell) => [cell.hour, cell.state]));
}

describe('buildFacade', () => {
  it('shows the desk from 06:00 to now, or from an earlier first busy hour, on a mono ruler every three hours', () => {
    const facade = build({ activity: [{ agentId: 'linus', hours: hours({ 9: 4 }), coveredFrom: null }] });
    expect(facade.hours).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(facade.labels.map((label) => label.text)).toEqual(['06', '09', '12', '15']);

    const early = build({ activity: [{ agentId: 'linus', hours: hours({ 2: 1 }), coveredFrom: null }] });
    expect(early.hours[0]).toBe(2);
  });

  it('shows the last six hours on a phone, so a row fits on one line', () => {
    expect(build({ span: 'phone' }).hours).toEqual([10, 11, 12, 13, 14, 15]);
  });

  it('starts the working day at 04:00: the desk still opens at 06:00, and a late night keeps the day', () => {
    const start = new Date(2026, 10, 28, 4, 0).getTime();
    const hour = (clock: number) => (clock - 4 + 24) % 24;
    const day = build({ dayStart: start, now: start + 11 * HOUR_MS + 20 * 60_000 });
    expect(day.hours[0]).toBe(hour(6));
    expect(day.firstClock).toBe('06:00');
    expect(day.labels.map((label) => label.text)).toEqual(['06', '09', '12', '15']);

    // 01:30 the next night: still Saturday's facade, from 06:00 to the 01:00 cell.
    const late = build({ dayStart: start, now: start + 21 * HOUR_MS + 30 * 60_000 });
    expect(late.hours[0]).toBe(hour(6));
    expect(late.hours.at(-1)).toBe(hour(1));
    expect(late.labels.map((label) => label.text)).toEqual(['06', '09', '12', '15', '18', '21', '00']);

    // An agent at work at 05:00 opens the desk at that hour.
    const early = build({ dayStart: start, now: start + 8 * HOUR_MS, activity: [{ agentId: 'linus', hours: hours({ 1: 2 }), coveredFrom: null }] });
    expect(early.firstClock).toBe('05:00');
  });

  it('marks worked hours dark and quiet hours with nothing but the tick', () => {
    const facade = build({ activity: [{ agentId: 'linus', hours: hours({ 9: 4, 10: 1 }), coveredFrom: null }] });
    const linus = states(facade, 'linus');
    expect(linus[9]).toBe('worked');
    expect(linus[10]).toBe('worked');
    expect(linus[11]).toBe('quiet');
    // An agent the route does not list ran nothing today: quiet, not unknown.
    expect(Object.values(states(facade, 'kim'))).toEqual(facade.hours.map(() => 'quiet'));
  });

  it('never draws an hour with no data like a quiet one', () => {
    // A cut-off transcript: hours before it are unknown; the boundary hour is known if it worked.
    const cut: AgentActivity = { agentId: 'linus', hours: hours({ 11: 3, 12: 2 }), coveredFrom: at(11, 30) };
    const linus = states(build({ activity: [cut] }), 'linus');
    expect(linus[10]).toBe('nodata');
    // Work another session counted before the cut-off is real and shows.
    const partly = states(build({ activity: [{ ...cut, hours: hours({ 8: 2, 11: 3 }) }] }), 'linus');
    expect(partly[7]).toBe('nodata');
    expect(partly[8]).toBe('worked');
    expect(linus[11]).toBe('worked');
    expect(linus[12]).toBe('worked');
    expect(linus[13]).toBe('quiet');
    // Before the route has answered, nothing is known for any agent.
    expect(new Set(Object.values(states(build({ activity: null }), 'kim')))).toEqual(new Set(['nodata']));
    // A read that timed out reaches up to now.
    const timedOut = states(build({ activity: [{ agentId: 'linus', hours: hours({}), coveredFrom: NOW }] }), 'linus');
    expect(new Set(Object.values(timedOut))).toEqual(new Set(['nodata']));
  });

  it('lights the hour an item still failing or waiting arose, red over warm over work', () => {
    const facade = build({
      activity: [{ agentId: 'linus', hours: hours({ 9: 4, 12: 2 }), coveredFrom: null }],
      entries: [entry('failing', 'linus', at(9, 40)), entry('waiting', 'linus', at(9, 10)), entry('waiting', 'linus', at(12, 5)), entry('working', 'linus', at(13))],
      counts: { failing: 1, waiting: 2 },
    });
    const linus = facade.rows.find((row) => row.agentId === 'linus')!;
    const nine = linus.cells.find((cell) => cell.hour === 9)!;
    expect(nine).toMatchObject({ state: 'failing', failing: 1, waiting: 1, worked: true });
    expect(linus.cells.find((cell) => cell.hour === 12)!.state).toBe('waiting');
    expect(linus.cells.find((cell) => cell.hour === 13)!.state).toBe('quiet');
    expect(cellWords(nine)).toBe('worked, 1 failing, 1 waiting');
    expect(facade.lightsOut).toBe(false);
  });

  it('puts what arose before the first hour shown on the first cell, and items with no agent on their own row', () => {
    const facade = build({
      span: 'phone',
      entries: [entry('waiting', 'kim', at(3)), entry('failing', undefined, at(14))],
      counts: { failing: 1, waiting: 1 },
    });
    expect(states(facade, 'kim')[10]).toBe('waiting');
    const unassigned = facade.rows.find((row) => row.name === 'Unassigned')!;
    expect(unassigned.cells.find((cell) => cell.hour === 14)!.state).toBe('failing');
  });

  it('lights the current hour blue while the agent works', () => {
    const facade = build({ agents: [line('linus', 'working'), line('kim')], activity: [{ agentId: 'linus', hours: hours({ 15: 2 }), coveredFrom: null }] });
    expect(states(facade, 'linus')[15]).toBe('live');
    expect(states(facade, 'linus')[14]).toBe('quiet');
    expect(states(facade, 'kim')[15]).toBe('quiet');
  });

  it('goes dark when nothing fails or waits (lights out)', () => {
    const facade = build({
      activity: [{ agentId: 'linus', hours: hours({ 9: 4 }), coveredFrom: null }],
      // Entries the heading no longer counts (an action in its undo window) do not light a cell.
      entries: [entry('waiting', 'linus', at(9))],
      counts: { failing: 0, waiting: 0 },
    });
    expect(facade.lightsOut).toBe(true);
    for (const row of facade.rows) {
      for (const cell of row.cells) expect(['worked', 'quiet', 'nodata']).toContain(cell.state);
    }
  });

  it('notches the ruler where the operator last looked, only when that is in view', () => {
    expect(build({ lastLook: at(13, 30) }).notch).toEqual({ cells: 7.5, at: at(13, 30) });
    expect(build({ lastLook: at(13, 30), span: 'phone' }).notch).toEqual({ cells: 3.5, at: at(13, 30) });
    expect(build({ lastLook: at(2) }).notch).toBeNull();
    expect(build({ lastLook: null }).notch).toBeNull();
  });

  it('keeps one row per agent line and adds agents that worked with no line of their own', () => {
    const facade = build({ activity: [{ agentId: 'tuna', hours: hours({ 10: 1 }), coveredFrom: null }], agentNames: new Map([['tuna', 'Tuna']]) });
    expect(facade.rows.map((row) => row.name)).toEqual(['Linus', 'Kim', 'Tuna']);
  });
});
