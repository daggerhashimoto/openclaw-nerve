import { describe, expect, it } from 'vitest';
import { seededRunStatus } from './runStatusSeed';

const T0 = 1_795_995_389_831;
const NOW = T0 + 60_000;
const KEY = 'agent:taylor:main';

// The shape of a 2026.11.12 chat.history answer for a claude-cli run, content stripped.
const event = (seq: number, ts: number, stream: string, data: Record<string, unknown>) => ({
  runId: 'run-1', seq, stream, ts, data, sessionKey: KEY, agentId: 'taylor',
});
const call = (seq: number, ts: number, id: string, name: string, args: Record<string, unknown>, doneAt?: number) => [
  event(seq, ts, 'tool', { phase: 'start', name, toolCallId: id, args }),
  ...(doneAt === undefined ? [] : [
    event(seq + 1, doneAt, 'tool', { phase: 'result', name, toolCallId: id }),
    event(seq + 2, doneAt, 'item', { itemId: `tool:${id}`, toolCallId: id, name, kind: 'tool', phase: 'end', status: 'completed' }),
  ]),
];
const history = (text: string, events: unknown[]) => ({
  messages: [],
  sessionInfo: { hasActiveRun: true },
  inFlightRun: { runId: 'run-1', text, startedAt: T0, sessionAbortable: true, events },
});

describe('seededRunStatus', () => {
  it('shows the call still out as that tool, counting every call of the run', () => {
    const res = history('Checking the profile kit.', [
      ...call(1, T0 + 1_000, 'tc-1', 'read', { path: 'brand/profile-kit.md' }, T0 + 1_200),
      ...call(4, T0 + 2_000, 'tc-2', 'exec', { command: 'sleep 25' }),
    ]);
    expect(seededRunStatus(res, NOW)).toEqual({
      runId: 'run-1',
      status: {
        status: 'THINKING',
        toolName: 'exec',
        toolDescription: 'Waiting',
        toolCall: expect.stringContaining('sleep 25'),
        toolSeq: 2,
        since: T0 + 2_000,
      },
    });
  });

  it('still shows the call out when it is older than the six the activity log keeps', () => {
    const done = Array.from({ length: 7 }, (_, i) => call(10 + i * 3, T0 + 5_000 + i * 100, `late-${i}`, 'read', { path: `f${i}` }, T0 + 5_050 + i * 100)).flat();
    const res = history('', [...call(1, T0 + 1_000, 'tc-out', 'exec', { command: 'npm test' }), ...done]);
    expect(seededRunStatus(res, NOW)?.status).toMatchObject({ status: 'THINKING', toolName: 'exec', toolSeq: 8, since: T0 + 1_000 });
  });

  it('thinks after its calls, also with text from before them, since its last call ended', () => {
    const res = history('An 804 character reply so far', [
      ...call(1, T0 + 1_000, 'tc-1', 'exec', { command: 'ls' }, T0 + 3_000),
      ...call(4, T0 + 4_000, 'tc-2', 'edit', { path: 'a.md' }, T0 + 4_400),
    ]);
    expect(seededRunStatus(res, NOW)?.status).toEqual({ status: 'THINKING', toolSeq: 2, since: T0 + 4_400 });
  });

  it('writes when the run has text and no calls, and thinks from its start before either', () => {
    expect(seededRunStatus(history('Here is the plan', []), NOW)?.status).toEqual({ status: 'STREAMING', since: T0 });
    expect(seededRunStatus(history('', []), NOW)?.status).toEqual({ status: 'THINKING', since: T0 });
  });

  it('thinks when the gateway reports a run going but sends no snapshot', () => {
    expect(seededRunStatus({ messages: [], sessionInfo: { hasActiveRun: true } }, NOW)).toEqual({
      runId: null,
      status: { status: 'THINKING', since: NOW },
    });
  });

  it('seeds nothing when no run is going, or the read says nothing of one', () => {
    expect(seededRunStatus({ messages: [], sessionInfo: { hasActiveRun: false } }, NOW)).toBeNull();
    expect(seededRunStatus({ messages: [] }, NOW)).toBeNull();
    expect(seededRunStatus(null, NOW)).toBeNull();
  });

  it('never dates a status after now, whatever the gateway clock says', () => {
    const res = history('', call(1, NOW + 5_000, 'tc-1', 'exec', { command: 'ls' }));
    expect(seededRunStatus(res, NOW)?.status.since).toBe(NOW);
  });

  it('starts from the wait of a run whose model provider fails, and only when it is the last thing said', () => {
    const retrying = { stream: 'run_status', ts: NOW, data: { phase: 'retrying', message: 'Provider temporarily unavailable. Retrying in 40s (5/8).', retryAt: NOW + 40_000 } };
    const seed = (events: unknown[], text = '') => seededRunStatus({ messages: [], sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'r', text, startedAt: NOW, events } } as never, NOW)?.status;
    expect(seed([retrying], 'Half a sen')).toMatchObject({ status: 'THINKING', retry: { message: retrying.data.message, retryAt: NOW + 40_000 } });
    expect(seed([retrying, { stream: 'run_status', ts: NOW, data: { phase: 'starting_model' } }])?.retry).toBeUndefined();
  });
});
