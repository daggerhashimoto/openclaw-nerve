import { beforeEach, describe, expect, it } from 'vitest';
import { forgetCallTimes, noteCallEnded, noteCalls, noteCallStarted, timeOfCall } from './callTimes';

const MINUTE = 60_000;

describe('callTimes', () => {
  beforeEach(forgetCallTimes);

  it('knows how long a watched call took, and nothing of one that was not', () => {
    noteCallStarted('call-with-a-long-id', 1_000);
    expect(timeOfCall('call-with-a-long-id', 0)).toEqual({ startedAt: 1_000 });
    noteCallEnded('call-with-a-long-id', 4_000);
    expect(timeOfCall('call-with-a-long-id', 0)).toEqual({ startedAt: 1_000, endedAt: 4_000 });
    expect(timeOfCall('another-call-long-id', 0)).toBeUndefined();
    expect(timeOfCall(undefined, 0)).toBeUndefined();
  });

  it('counts a call that is told of twice once', () => {
    noteCallStarted('call-with-a-long-id', 1_000);
    noteCallStarted('call-with-a-long-id', 1_500);
    noteCallEnded('call-with-a-long-id', 4_000);
    noteCallEnded('call-with-a-long-id', 9_000);
    noteCalls([{ id: 'call-with-a-long-id', startedAt: 1_000, completedAt: 4_000 }]);
    expect(timeOfCall('call-with-a-long-id', 0)).toEqual({ startedAt: 1_000, endedAt: 4_000 });
  });

  it('tells calls apart whose provider counts from 0 in every reply', () => {
    noteCalls([{ id: 'exec:0', startedAt: 10 * MINUTE, completedAt: 11 * MINUTE }, { id: 'exec:0', startedAt: 60 * MINUTE, completedAt: 62 * MINUTE }]);
    expect(timeOfCall('exec:0', 10 * MINUTE)?.endedAt).toBe(11 * MINUTE);
    expect(timeOfCall('exec:0', 59 * MINUTE)?.endedAt).toBe(62 * MINUTE);
    // Far from both: a third call, which nobody watched
    expect(timeOfCall('exec:0', 200 * MINUTE)).toBeUndefined();
  });
});
