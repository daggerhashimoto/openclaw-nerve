import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecApproval } from '@/features/attention/execApprovals';
import type { NativeApproval } from '@/features/attention/nativeApproval';
import { approvalsOfChat, endWords } from '@/features/approvals/chatApprovals';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { PendingInput } from '../intervention';
import { boxEdge, boxState, fieldWords } from './boxState';
import { failureNote, failureTitle } from './failureWords';
import { transcriptWaits } from './needs';
import { approveTask, sendTaskBack } from './taskCall';
import { columnOf } from './useColumn';
import { cronFailure } from './useCronFailure';
import { waitingWords } from './waitingWords';

const NOTHING = { working: false, ok: false, asks: false, review: false, failed: false };
const CHAT = 'agent:ada:main';

describe('what the box is for', () => {
  it('puts what the agent needs before its work, and its work before what is over', () => {
    const all = { working: true, ok: true, asks: true, review: true, failed: true };
    const order = ['ok', 'asks', 'working', 'review', 'failed'] as const;
    let left = { ...all };
    for (const state of order) {
      expect(boxState(left)).toBe(state);
      left = { ...left, [state]: false };
    }
    expect(boxState(NOTHING)).toBe('rest');
  });

  it('lights its edge in the color of the state, and says in the field what it is for', () => {
    expect(['rest', 'working', 'asks', 'ok', 'review', 'failed'].map((state) => boxEdge(state as 'rest'))).toEqual(['off', 'live', 'operator', 'operator', 'operator', 'error']);
    expect(fieldWords('ok', 'Ada')).toBe('Or tell Ada what to do instead');
    expect(fieldWords('failed', 'Ada')).toBe('Message Ada');
  });

  it('counts a column in design pixels, so larger text makes it narrower', () => {
    expect([columnOf(832, 15), columnOf(620, 15), columnOf(621, 15), columnOf(440, 15)]).toEqual(['wide', 'narrow', 'wide', 'slim']);
    expect(columnOf(832, 24)).toBe('narrow');
    expect(columnOf(480, 24)).toBe('slim');
    expect(columnOf(480, 10)).toBe('wide');
  });
});

describe('a failed run in words', () => {
  const now = new Date(2026, 10, 23, 10, 26).getTime();
  const at = (hours: number, minutes: number, day = 23) => new Date(2026, 10, day, hours, minutes).getTime();

  it('says which, when, and when it tries again', () => {
    expect(failureTitle({ what: 'Inbox triage', at: at(10, 15) }, now)).toBe('Inbox triage failed at 10:15');
    expect(failureNote({ next: at(10, 45) }, now)).toBe('It tries again by itself at 10:45.');
    expect(failureTitle({ what: 'Inbox triage', at: at(14, 0, 20) }, now)).toBe('Inbox triage failed on Friday at 14:00');
    expect(failureNote({ next: at(8, 0, 24) }, now)).toBe('It tries again by itself tomorrow at 08:00.');
  });

  it('says why when nothing else is known, and nothing when that is not known either', () => {
    expect(failureTitle({ what: 'The last run' }, now)).toBe('The last run failed');
    expect(failureNote({ reason: 'The mail server did not answer' }, now)).toBe('The mail server did not answer.');
    expect(failureNote({ next: at(10, 0), reason: ' ' }, now)).toBe('');
  });
});

describe('the cron of a chat', () => {
  const job = (more: Partial<CronJob>) => ({ id: 'c', name: 'Inbox triage', enabled: true, lastStatus: 'error', lastRun: '2026-11-23T07:15:00Z', nextRun: '2026-11-23T07:45:00Z', lastError: 'No answer', ...more }) as CronJob;

  it('failed when its last run did', () => {
    expect(cronFailure(job({}))).toEqual({ what: 'Inbox triage', at: Date.parse('2026-11-23T07:15:00Z'), next: Date.parse('2026-11-23T07:45:00Z'), reason: 'No answer' });
    expect(cronFailure(job({ enabled: false }))?.next).toBeUndefined();
  });

  it('did not fail while it runs, after a good run, and after a good check since', () => {
    expect(cronFailure(job({ running: true }))).toBeNull();
    expect(cronFailure(job({ lastStatus: 'ok' }))).toBeNull();
    expect(cronFailure(job({ lastStatus: 'skipped' }))).toBeNull();
    expect(cronFailure(job({ consecutiveErrors: 0, lastTriggerEvalAtMs: Date.parse('2026-11-23T07:20:00Z') }))).toBeNull();
  });
});

describe('OKs of a chat', () => {
  const command = (id: string, createdAt: number, sessionKey: string | null = CHAT) => ({ id, createdAt, sessionKey: sessionKey ?? undefined, command: id, decisions: [] }) as unknown as ExecApproval;
  const plugin = { id: 'p', created: 2, sessionKey: CHAT, title: 'Publish' } as unknown as NativeApproval;

  it('are only its own, commands and plugins, the oldest first', () => {
    const mine = approvalsOfChat(CHAT, [command('late', 3), command('other', 0, 'agent:bob:main'), command('none', 0, null), command('early', 1)], [plugin, { ...plugin, id: 'x', sessionKey: undefined }]);
    expect(mine.map(({ kind, id }) => `${kind} ${id}`)).toEqual(['command early', 'plugin p', 'command late']);
  });

  it('say in the transcript what waits, what was refused and what was withdrawn', () => {
    const over = (id: string, end: 'allowed' | 'denied' | 'withdrawn' | 'expired') => ({ approval: command(id, 1), end, at: 1, here: true });
    expect(transcriptWaits({
      questions: [], approvals: approvalsOfChat(CHAT, [command('now', 5)], [plugin]), ended: [over('a', 'allowed'), over('b', 'denied'), over('c', 'withdrawn'), over('d', 'expired')],
    })).toEqual({ asks: false, commands: [{ command: 'b', state: 'denied' }, { command: 'c', state: 'withdrawn' }, { command: 'now', state: 'waiting' }] });
  });

  it('are said to be answered elsewhere only when they were', () => {
    expect(endWords({ end: 'denied', here: false })).toBe('The command was denied elsewhere.');
    expect(endWords({ end: 'allowed', here: true })).toBe('The command was allowed.');
    expect(endWords({ end: 'answered', here: false })).toBe('The command was answered elsewhere.');
    expect(endWords({ end: 'expired', here: false })).toBe('Time ran out, so the command did not run.');
  });
});

describe('a message that waits, in words', () => {
  const row = (more: Partial<PendingInput>) => waitingWords({ id: 'a', preview: 'x', attachments: 0, state: 'queued', tools: [], ...more });
  it('says what will happen, or what was just answered', () => {
    expect(row({})).toBe('Goes in when this reply ends');
    expect(row({ reason: 'The reply ended.' })).toBe('The reply ended.');
    expect(row({ note: 'Steer accepted. Waiting for receipt…', reason: 'old' })).toBe('Steer accepted. Waiting for receipt…');
    expect(row({ state: 'waiting', now: 'blocked' })).toBe('This runtime cannot interrupt the wait.');
    expect(row({ state: 'waiting' })).toBe('Waiting for this reply to take it');
  });
});

describe('the answer to a task', () => {
  const task = { id: 'a b', version: 3, creationId: 'born' } as KanbanTask;
  const calls = (answers: [number, object][]) => {
    const fetch = vi.fn(async (...request: [string, RequestInit]) => {
      void request;
      const [status, body] = answers.shift()!;
      return new Response(JSON.stringify(body), { status });
    });
    vi.stubGlobal('fetch', fetch);
    return () => fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))]);
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('approves the version that was read', async () => {
    const sent = calls([[200, {}]]);
    expect(await approveTask(task)).toBeNull();
    expect(sent()).toEqual([['/api/kanban/tasks/a%20b/approve', { version: 3 }]]);
  });

  it('sends back with the note and starts the agent again', async () => {
    const sent = calls([[200, { version: 4 }], [200, {}]]);
    expect(await sendTaskBack(task, 'Shorter')).toBeNull();
    expect(sent()).toEqual([
      ['/api/kanban/tasks/a%20b/reject', { version: 3, note: 'Shorter' }],
      ['/api/kanban/tasks/a%20b/execute', { version: 4, creationId: 'born' }],
    ]);
  });

  it('says why when it did not go through, and starts nothing then', async () => {
    const sent = calls([[409, { error: 'version_conflict', details: 'The task changed since you reviewed it' }]]);
    expect(await sendTaskBack(task, 'Shorter')).toBe('The task was not sent back. The task changed since you reviewed it.');
    expect(sent()).toHaveLength(1);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await approveTask(task)).toBe('The task was not approved. Nerve did not answer.');
  });
});
