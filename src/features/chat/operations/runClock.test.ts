import { describe, it, expect } from 'vitest';
import {
  RunClocks,
  activeSessionStartedAt,
  extractLifecycleStartedAt,
  roomKeysForFrame,
} from './runClock';

const T0 = 1_700_000_000_000;
const MAIN = 'agent:main:main';
const SUB = 'agent:main:subagent:research';
const CRON = 'agent:linus:cron:job-1';
const CRON_RUN = `${CRON}:run:sess-1`;

describe('RunClocks', () => {
  it('preserves an active clock across mid-flight observations', () => {
    const clocks = new RunClocks();
    expect(clocks.noteSend(MAIN, T0)).toBe(T0);
    expect(clocks.noteActive(MAIN, T0 + 30_000)).toBe(T0);
    expect(clocks.get(MAIN, T0 + 45_000)?.startedAt).toBe(T0);
  });

  it('keeps the optimistic send start when lifecycle_start lands shortly after', () => {
    const clocks = new RunClocks();
    clocks.noteSend(MAIN, T0);
    expect(clocks.noteStart(MAIN, T0 + 120, 'gw-run-1', T0 + 120)).toBe(T0);
    expect(clocks.get(MAIN, T0 + 200)).toEqual({
      startedAt: T0,
      source: 'start',
      runId: 'gw-run-1',
      lastTouchedAt: T0 + 120,
    });
  });

  it('starts fresh when a new explicit start arrives after a previous run ended', () => {
    const clocks = new RunClocks();
    clocks.noteSend(MAIN, T0);
    clocks.clear(MAIN, T0 + 2_000);
    expect(clocks.get(MAIN, T0 + 2_000)).toBeNull();
    expect(clocks.noteStart(MAIN, T0 + 3_000, 'run-2', T0 + 3_000)).toBe(T0 + 3_000);
  });

  it('lets a live session row upgrade an empty or mid-flight observation, but never a live send or ended run', () => {
    const clocks = new RunClocks();
    // Observed mid-flight at T0 + 20s, then sessions.list reveals it began at T0.
    expect(clocks.noteActive(SUB, T0 + 20_000)).toBe(T0 + 20_000);
    expect(clocks.noteSession(SUB, T0, T0 + 21_000)).toBe(T0);
    expect(clocks.get(SUB, T0 + 22_000)?.startedAt).toBe(T0);

    // Once the run clears, a stale sessions.list row from that run is rejected.
    clocks.clear(SUB, T0 + 30_000);
    expect(clocks.noteSession(SUB, T0, T0 + 31_000)).toBeNull();
    expect(clocks.get(SUB, T0 + 31_000)).toBeNull();

    // A fresh run started via handleSend is never overwritten by an older sessions.list row.
    clocks.noteSend(MAIN, T0 + 40_000);
    expect(clocks.noteSession(MAIN, T0 + 10_000, T0 + 41_000)).toBe(T0 + 40_000);
  });

  it('always adopts an authoritative snapshot startedAt, including across runs', () => {
    const clocks = new RunClocks();
    clocks.noteActive(MAIN, T0 + 90_000);
    expect(clocks.noteSnapshot(MAIN, T0, 'run-1', T0 + 90_000)).toBe(T0);
    expect(clocks.noteSnapshot(MAIN, T0 + 200_000, 'run-2', T0 + 210_000)).toBe(T0 + 200_000);
  });

  it('keeps an existing clock when a snapshot omits startedAt, unless it names another gateway snapshot run', () => {
    const clocks = new RunClocks();
    // Local send id may differ from gateway snapshot runId — still the same run.
    clocks.noteSend(MAIN, T0, 'client-run-1');
    expect(clocks.noteSnapshotWithoutStart(MAIN, 'gw-run-1', T0 + 25_000)).toBe(T0);

    // Once a gateway snapshot established gw-run-1, a snapshot for gw-run-2 starts fresh.
    clocks.noteSnapshot(MAIN, T0, 'gw-run-1', T0 + 30_000);
    expect(clocks.noteSnapshotWithoutStart(MAIN, 'gw-run-2', T0 + 60_000)).toBe(T0 + 60_000);
  });

  it('tracks cron run frames under both the run key and its parent cron room key', () => {
    const clocks = new RunClocks();
    expect(roomKeysForFrame(CRON_RUN)).toEqual([CRON_RUN, CRON]);
    expect(clocks.noteStartForFrame(CRON_RUN, undefined, T0, 'run-cron', T0)).toBe(T0);
    expect(clocks.get(CRON, T0 + 10_000)?.startedAt).toBe(T0);
    expect(clocks.noteActiveForFrame(undefined, CRON, T0 + 15_000)).toBe(T0);

    clocks.clearForFrame(CRON_RUN, undefined, T0 + 20_000);
    expect(clocks.get(CRON, T0 + 20_000)).toBeNull();
    expect(clocks.get(CRON_RUN, T0 + 20_000)).toBeNull();
  });

  it('prunes inactive entries after 12 hours while preserving long-running active runs', () => {
    const clocks = new RunClocks();
    // Abandoned entry with no updates for > 12h is pruned.
    clocks.noteSend(MAIN, T0);
    expect(clocks.get(MAIN, T0 + 13 * 60 * 60 * 1000)).toBeNull();

    // Long-running live run that keeps reporting activity retains its original startedAt past 12h.
    clocks.noteStart(SUB, T0, 'long-run', T0);
    expect(clocks.noteActive(SUB, T0 + 8 * 60 * 60 * 1000)).toBe(T0);
    expect(clocks.noteSession(SUB, T0, T0 + 13 * 60 * 60 * 1000)).toBe(T0);
    expect(clocks.get(SUB, T0 + 14 * 60 * 60 * 1000)?.startedAt).toBe(T0);

    clocks.clearAll();
    expect(clocks.get(SUB, T0 + 14 * 60 * 60 * 1000 + 1_000)).toBeNull();
  });

  it('allows a strictly newer sessions.list startedAt to replace a prior session-sourced run', () => {
    const clocks = new RunClocks();
    // Run A started at T0, observed via sessions.list.
    expect(clocks.noteSession(SUB, T0, T0 + 5_000)).toBe(T0);
    // Same or older poll row keeps T0.
    expect(clocks.noteSession(SUB, T0, T0 + 10_000)).toBe(T0);
    expect(clocks.noteSession(SUB, T0 - 5_000, T0 + 12_000)).toBe(T0);
    // Run A ended silently and run B started at T0 + 60s -> adopts run B's startedAt.
    expect(clocks.noteSession(SUB, T0 + 60_000, T0 + 65_000)).toBe(T0 + 60_000);
    expect(clocks.get(SUB, T0 + 70_000)?.startedAt).toBe(T0 + 60_000);

    // An optimistic send is still protected from older or newer sessions.list rows.
    clocks.noteSend(MAIN, T0 + 100_000);
    expect(clocks.noteSession(MAIN, T0 + 90_000, T0 + 101_000)).toBe(T0 + 100_000);
    expect(clocks.noteSession(MAIN, T0 + 101_000, T0 + 102_000)).toBe(T0 + 100_000);
  });

  it('ignores a terminal clear whose runId belongs to a different run than the tracked clock', () => {
    const clocks = new RunClocks();
    clocks.noteStart(MAIN, T0 + 10_000, 'run-B', T0 + 10_000);

    // Late terminal frame for run-A leaves run-B and clearedThrough untouched.
    clocks.clear(MAIN, T0 + 12_000, 'run-A');
    expect(clocks.get(MAIN, T0 + 15_000)?.startedAt).toBe(T0 + 10_000);
    expect(clocks.get(MAIN, T0 + 15_000)?.runId).toBe('run-B');

    // Terminal frame for run-B clears it cleanly.
    clocks.clear(MAIN, T0 + 20_000, 'run-B');
    expect(clocks.get(MAIN, T0 + 20_000)).toBeNull();

    // Entries with a null runId (e.g. session-seeded) still clear on a terminal frame.
    clocks.noteSession(SUB, T0 + 30_000, T0 + 31_000);
    clocks.clear(SUB, T0 + 35_000, 'run-sub');
    expect(clocks.get(SUB, T0 + 35_000)).toBeNull();
  });
});

describe('activeSessionStartedAt', () => {
  it('returns startedAt only for live sessions whose startedAt is not from a finished run', () => {
    expect(activeSessionStartedAt(undefined)).toBeNull();
    expect(activeSessionStartedAt({ key: MAIN, hasActiveRun: true, startedAt: T0 })).toBe(T0);
    expect(activeSessionStartedAt({ key: SUB, status: 'running', startedAt: T0, endedAt: T0 - 1_000 })).toBe(T0);
    expect(activeSessionStartedAt({ key: MAIN, hasActiveRun: false, startedAt: T0 })).toBeNull();
    expect(activeSessionStartedAt({ key: MAIN, hasActiveRun: true, startedAt: T0, endedAt: T0 + 5_000 })).toBeNull();
    expect(activeSessionStartedAt({ key: MAIN, hasActiveRun: true })).toBeNull();
  });
});

describe('extractLifecycleStartedAt', () => {
  it('reads a finite positive startedAt from lifecycle event data', () => {
    expect(extractLifecycleStartedAt({ phase: 'start', startedAt: T0 })).toBe(T0);
    expect(extractLifecycleStartedAt({ phase: 'start' })).toBeNull();
    expect(extractLifecycleStartedAt({ phase: 'start', startedAt: 0 })).toBeNull();
    expect(extractLifecycleStartedAt(null)).toBeNull();
  });
});
