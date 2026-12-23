import { describe, expect, it } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { sessionPaneState } from '@/lib/paneState';
import type { Session } from '@/types';
import { answeringAsks, ASK_WINDOW_MS, askChatKeys, asksRead, buildBoard, chatKeysToday, type BoardInput } from './buildBoard';
import { headlineFor } from './briefCopy';
import { DISMISS_STAMP, dismissRequest, laterKeyOf, laterUntil } from './later';
import { buildWorkingSlots } from './slots/buildWorkingSlots';
import { buildDay, splitDeskChats, flattenChats } from './today/buildDay';
import type { ThreadSummary } from './useAttentionSummaries';

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();
const on = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();
const HOUR = 3_600_000;

const LIVE = { state: 'live' as const, checkedAt: NOW };

function input(overrides: Partial<BoardInput> = {}): BoardInput {
  return {
    now: NOW,
    lastLook: null,
    seen: new Set(),
    tasks: [],
    proposals: [],
    crons: [],
    sessions: [],
    agentStatus: {},
    busyState: {},
    sources: { tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: LIVE },
    summaries: {},
    agentNames: new Map([['main', 'Kim'], ['linus', 'Linus'], ['lifestyle', 'Tuna']]),
    ...overrides,
  };
}

function review(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 'r1',
    title: 'Fix the flaky retry test',
    status: 'review',
    priority: 'normal',
    assignee: 'agent:main',
    createdBy: 'operator',
    createdAt: at(8),
    updatedAt: at(13),
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Patched the retry backoff. All 212 tests passed on CI.',
    resultAt: at(13),
    ...overrides,
  };
}

const asked = (ask: string, lastAt = at(14)): ThreadSummary => ({ status: 'ready', text: 'Did the work.', lastSpeaker: 'agent', lastAt, judged: true, ask });

const LINUS: Session = { key: 'agent:linus:main', updatedAt: at(14, 30) };
const LINUS_RUN_A: Session = { key: 'agent:linus:subagent:a', spawnedBy: 'agent:linus:main', status: 'running', updatedAt: at(14, 20) };
const LINUS_RUN_B: Session = { key: 'agent:linus:subagent:b', spawnedBy: 'agent:linus:main', status: 'done', endedAt: at(14), updatedAt: at(14) };
const TUNA: Session = { key: 'agent:lifestyle:telegram:tuna:direct:42', channel: 'telegram', updatedAt: at(12, 40) };

describe('buildBoard: one waiting signal', () => {
  it('a chat waits only when its newest message is the agent\'s and the model returned an ask', () => {
    const board = buildBoard(input({
      sessions: [TUNA, { key: 'agent:main:main', updatedAt: at(14) }, { key: 'agent:linus:main', updatedAt: at(13) }],
      summaries: {
        [TUNA.key]: asked('What is this place near the park, and should I label it?', at(12, 40)),
        'agent:main:main': { status: 'ready', text: 'Shipped it.', lastSpeaker: 'agent', judged: true },
        // The operator spoke last: whatever the old text said, nothing waits.
        'agent:linus:main': { status: 'ready', text: 'Asked whether to merge.', lastSpeaker: 'operator', judged: true },
      },
    }));
    expect(board.lanes.waiting.map((item) => [item.kind, item.title, item.detail.ask])).toEqual([
      ['ask', 'Tuna', 'What is this place near the park, and should I label it?'],
    ]);
    const tuna = board.lanes.waiting[0];
    expect(tuna).toMatchObject({
      key: `asks:${TUNA.key}:ask:${at(12, 40)}`,
      source: 'asks',
      ownerId: 'lifestyle',
      open: { type: 'session', key: TUNA.key },
      detail: { sessionKey: TUNA.key, chatName: 'Tuna on telegram' },
    });
    expect(board.chats.get(TUNA.key)).toEqual({ lane: 'waiting', ask: 'What is this place near the park, and should I label it?' });
    expect(board.chats.get('agent:main:main')).toBeUndefined();
    expect(board.counts.waiting).toBe(1);
  });

  it('a new question from the same chat is a new item', () => {
    const first = buildBoard(input({ sessions: [TUNA], summaries: { [TUNA.key]: asked('Label it?', at(12)) } }));
    const second = buildBoard(input({ sessions: [TUNA], summaries: { [TUNA.key]: asked('And this one?', at(12, 40)) } }));
    expect(first.lanes.waiting[0].key).not.toBe(second.lanes.waiting[0].key);
  });

  it('a parent with a working subagent is working, not waiting, even when its summary asks', () => {
    const board = buildBoard(input({
      sessions: [LINUS, LINUS_RUN_A, LINUS_RUN_B],
      summaries: { [LINUS.key]: asked('Should I switch the voice setting once the branch is ready, or wait for your review?') },
    }));
    expect(board.lanes.waiting).toEqual([]);
    expect(board.chats.get(LINUS.key)).toEqual({ lane: 'working' });
    expect(board.chats.get(LINUS_RUN_A.key)).toEqual({ lane: 'working' });
    expect(board.chats.get(LINUS_RUN_B.key)).toBeUndefined();
    expect(board.counts).toMatchObject({ waiting: 0, working: 1 });
    // Once both runs end, the same ask makes it wait.
    const after = buildBoard(input({
      sessions: [LINUS, { ...LINUS_RUN_A, status: 'done', endedAt: at(14, 40) }, LINUS_RUN_B],
      summaries: { [LINUS.key]: asked('Should I open the PRs?') },
    }));
    expect(after.chats.get(LINUS.key)).toEqual({ lane: 'waiting', ask: 'Should I open the PRs?' });
  });

  it('a subagent\'s thread never waits on the operator: its user is the agent that spawned it', () => {
    const run: Session = { key: 'agent:main:subagent:x', spawnedBy: 'agent:main:main', status: 'done', endedAt: at(14), updatedAt: at(14) };
    const board = buildBoard(input({
      sessions: [{ key: 'agent:main:main', updatedAt: at(14, 10) }, run],
      summaries: { [run.key]: asked('Want me to also bump the timeout?') },
    }));
    expect(board.lanes.waiting).toEqual([]);
    expect(board.chats.get(run.key)).toBeUndefined();
  });

  it('decisions wait too, approvals first, then asks and reviews by age', () => {
    const board = buildBoard(input({
      tasks: [review({ updatedAt: at(10), resultAt: at(10) })],
      approvals: [{ id: 'a1', command: 'rm -rf build', agentId: 'main', sessionKey: 'agent:main:main', decisions: ['allow-once', 'deny'], createdAt: at(14, 50) }],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: LIVE, approvals: LIVE },
      sessions: [TUNA, { key: 'agent:main:main', updatedAt: at(14, 50), status: 'running' }],
      summaries: { [TUNA.key]: asked('Label it?', at(12, 40)) },
    }));
    expect(board.lanes.waiting.map((item) => item.kind)).toEqual(['approval', 'review', 'ask']);
    // The chat an approval holds waits on the operator, even while its run is held open.
    expect(board.chats.get('agent:main:main')).toEqual({ lane: 'waiting', why: 'Approval' });
    expect(board.counts.waiting).toBe(3);
  });
});

describe('buildBoard: lanes and counts', () => {
  it('puts everything in one lane by its light, and counts agents, not sessions', () => {
    const failingCron: CronJob = { id: 'c1', name: 'location-watch', enabled: true, scheduleKind: 'cron', payloadKind: 'agentTurn', lastStatus: 'error', lastRun: new Date(at(14, 42)).toISOString(), lastError: 'model timeout' };
    const board = buildBoard(input({
      crons: [failingCron],
      tasks: [review()],
      sessions: [LINUS, LINUS_RUN_A, { key: 'agent:main:main', updatedAt: at(9) }, { key: 'agent:main:subagent:old', spawnedBy: 'agent:main:main', status: 'done', updatedAt: at(9) }, TUNA, { key: 'agent:lifestyle:main', updatedAt: at(8) }],
      summaries: { [TUNA.key]: asked('Label it?') },
    }));
    expect(board.lanes.failing.map((item) => item.kind)).toEqual(['cron-failed']);
    expect(board.lanes.waiting.map((item) => item.kind).sort()).toEqual(['ask', 'review']);
    expect(board.lanes.working.map((item) => item.kind)).toEqual(['session-running']);
    expect(board.counts).toEqual({ failing: 1, waiting: 2, working: 1, agents: 3 });
    expect(new Set(board.entries.map((entry) => entry.lane))).toEqual(new Set(['failing', 'waiting', 'working']));
    expect(board.entries.find((entry) => entry.lane === 'working')).toMatchObject({ agentId: 'linus', sessionKey: LINUS_RUN_A.key, parentKey: LINUS.key });
    expect(headlineFor(board.counts, board.brief.allClear).text).toBe('1 failing · 2 waiting on you · 1 working');
  });

  it('carries a review\'s result as its evidence, with one measure', () => {
    const board = buildBoard(input({ tasks: [review({ result: 'Opened PR #460 with the fix. Checks are green.' })] }));
    expect(board.lanes.waiting[0].detail).toMatchObject({ evidence: 'Opened PR #460 with the fix. Checks are green.', measure: 'PR #460' });
  });
});

describe('buildBoard: the asks source and the all-clear', () => {
  const quiet = (summaries: Record<string, ThreadSummary>) => buildBoard(input({ sessions: [TUNA], summaries }));

  it('holds the all-clear while a chat\'s summary has not answered or is being written', () => {
    expect(quiet({}).brief.sources.asks).toEqual({ state: 'loading' });
    expect(quiet({}).brief.allClear).toBe(false);
    expect(quiet({ [TUNA.key]: { status: 'pending', text: 'Old text.', lastSpeaker: 'agent' } }).brief.allClear).toBe(false);
  });

  it('says the chats could not be read when a summary errored, and still holds the all-clear', () => {
    const board = quiet({ [TUNA.key]: { status: 'error' } });
    expect(board.brief.sources.asks).toEqual({ state: 'error' });
    expect(board.brief.allClear).toBe(false);
    // Stale text kept through a back-off is not a judgement either.
    expect(quiet({ [TUNA.key]: { status: 'ready', text: 'Old.', lastSpeaker: 'agent' } }).brief.sources.asks).toEqual({ state: 'error' });
  });

  it('is clear once every chat is judged, empty, or last spoken to by the operator', () => {
    expect(quiet({ [TUNA.key]: { status: 'ready', text: 'Told the weather.', lastSpeaker: 'agent', judged: true } }).brief.allClear).toBe(true);
    expect(quiet({ [TUNA.key]: { status: 'empty' } }).brief.allClear).toBe(true);
    expect(quiet({ [TUNA.key]: { status: 'pending', lastSpeaker: 'operator' } }).brief.allClear).toBe(true);
  });

  it('needs no summary for a chat that is working, spawned, or quiet for longer than a question waits', () => {
    const board = buildBoard(input({
      sessions: [LINUS, LINUS_RUN_A, { key: 'agent:main:main', updatedAt: NOW - ASK_WINDOW_MS - HOUR }],
    }));
    expect(board.brief.sources.asks?.state).toBe('live');
  });

  it('follows the sessions while they load', () => {
    const board = buildBoard(input({ sources: { tasks: LIVE, proposals: LIVE, crons: LIVE, sessions: { state: 'loading' } } }));
    expect(board.brief.sources.asks).toEqual({ state: 'loading' });
  });

  it('lists today\'s chats for the summaries, never crons or summary runs', () => {
    expect(chatKeysToday([
      TUNA,
      { key: 'agent:main:cron:job', updatedAt: at(14) },
      { key: 'agent:main:explicit:model-run-1', updatedAt: at(14) },
      { key: 'agent:main:main', updatedAt: at(9) - 24 * HOUR },
    ], NOW)).toEqual([TUNA.key]);
  });

  it('lists the chats a question can come from, newest first: three days back, never crons, summary runs or spawned runs', () => {
    expect(askChatKeys([
      TUNA,
      { key: 'agent:main:main', updatedAt: at(9) - 24 * HOUR },
      LINUS,
      LINUS_RUN_B,
      { key: 'agent:main:cron:job', updatedAt: at(14) },
      { key: 'agent:main:explicit:model-run-1', updatedAt: at(14) },
      { key: 'agent:lifestyle:main', updatedAt: NOW - ASK_WINDOW_MS - HOUR },
    ], NOW)).toEqual([LINUS.key, TUNA.key, 'agent:main:main']);
  });
});

describe('buildBoard: a question asked before the working day', () => {
  // 08:00: the working day began at 04:00, after both questions.
  const MORNING = on(29, 8);
  const LATE = on(28, 22);
  const SMALL_HOURS = on(29, 3, 30);
  const LINUS_LATE: Session = { key: 'agent:linus:main', updatedAt: LATE };
  const TUNA_SMALL: Session = { ...TUNA, updatedAt: SMALL_HOURS };

  it('still waits in the morning, asked at 22:00 or at 03:30, though Today does not list its chat', () => {
    const board = buildBoard(input({
      now: MORNING,
      sessions: [LINUS_LATE, TUNA_SMALL],
      summaries: {
        [LINUS_LATE.key]: asked('Merge it or wait for CI?', LATE),
        [TUNA.key]: asked('Should I label it?', SMALL_HOURS),
      },
    }));
    expect(board.lanes.waiting.map((item) => [item.title, item.detail.ask])).toEqual([
      ['Linus', 'Merge it or wait for CI?'],
      ['Tuna', 'Should I label it?'],
    ]);
    expect(board.counts.waiting).toBe(2);
    expect(board.brief.allClear).toBe(false);
    expect(board.chats.get(LINUS_LATE.key)).toEqual({ lane: 'waiting', ask: 'Merge it or wait for CI?' });
    // Today stays day-bound.
    expect(chatKeysToday([LINUS_LATE, TUNA_SMALL], MORNING)).toEqual([]);
  });

  it('holds the all-clear until the question\'s summary answers', () => {
    const board = buildBoard(input({ now: MORNING, sessions: [LINUS_LATE] }));
    expect(board.brief.sources.asks).toEqual({ state: 'loading' });
    expect(board.brief.allClear).toBe(false);
    // Left out of the request, it reads as not read, never as clear.
    const unasked = buildBoard(input({ now: MORNING, sessions: [LINUS_LATE], summariesAsked: new Set() }));
    expect(unasked.brief.sources.asks).toEqual({ state: 'error' });
    // A pending answer left from before it fell out of the request is never written over: not read.
    const dropped = buildBoard(input({
      now: MORNING,
      sessions: [LINUS_LATE],
      summaries: { [LINUS_LATE.key]: { status: 'pending', text: 'Old.', lastSpeaker: 'agent' } },
      summariesAsked: new Set(),
    }));
    expect(dropped.brief.sources.asks).toEqual({ state: 'error' });
  });

  it('a chat read before does not take the board back to loading while it is read again', () => {
    const rereading = { [LINUS.key]: { status: 'pending' as const, text: 'Shipped it.', lastSpeaker: 'agent' as const, lastAt: at(14, 30) } };
    // Its first read holds the all-clear.
    const first = buildBoard(input({ sessions: [LINUS], summaries: rereading }));
    expect(first.brief.sources.asks).toEqual({ state: 'loading' });
    expect(first.brief.allClear).toBe(false);

    // Read before: a new message being judged neither holds the board nor shows an ask yet.
    const read = new Set([LINUS.key]);
    const again = buildBoard(input({ sessions: [LINUS], summaries: rereading, asksRead: read }));
    expect(again.brief.sources.asks).toMatchObject({ state: 'live' });
    expect(again.brief.allClear).toBe(true);
    expect(again.lanes.waiting).toEqual([]);

    // Back on the Desk with the last answers: the board stands as it was until they are read again.
    const summaries = { [LINUS.key]: asked('Merge it or wait for CI?', at(14, 30)) };
    const back = buildBoard(input({ sessions: [LINUS], summaries, summariesStale: true, asksRead: read }));
    expect(back.brief.sources.asks).toMatchObject({ state: 'live' });
    expect(back.lanes.waiting.map((item) => item.detail.ask)).toEqual(['Merge it or wait for CI?']);
    expect(buildBoard(input({ sessions: [LINUS], summaries, summariesStale: true })).brief.sources.asks).toEqual({ state: 'loading' });

    // A failed read is still said, read before or not.
    const failed = buildBoard(input({ sessions: [LINUS], summaries: { [LINUS.key]: { status: 'error', text: 'Shipped it.' } }, asksRead: read }));
    expect(failed.brief.sources.asks).toEqual({ state: 'error' });
  });

  it('[CR#9] treats status error summaries as unreadable even when cached lastSpeaker/judged remain, while keeping fallback asks', () => {
    const staleOperator = buildBoard(input({
      sessions: [LINUS],
      summaries: {
        [LINUS.key]: { status: 'error', text: 'Synced.', lastSpeaker: 'operator', lastAt: at(14, 0), judged: true },
      },
      asksRead: new Set([LINUS.key]),
    }));
    expect(staleOperator.brief.sources.asks).toEqual({ state: 'error' });
    expect(staleOperator.brief.allClear).toBe(false);
    expect(staleOperator.lanes.waiting).toEqual([]);
    expect(asksRead(new Set(), { [LINUS.key]: { status: 'error', lastSpeaker: 'operator', judged: true } }).size).toBe(0);

    const fallbackAsk = buildBoard(input({
      sessions: [LINUS],
      summaries: {
        [LINUS.key]: { status: 'error', text: 'Asked.', lastSpeaker: 'agent', lastAt: at(14, 30), judged: true, ask: 'Deploy now?' },
      },
      asksRead: new Set([LINUS.key]),
    }));
    expect(fallbackAsk.brief.sources.asks).toEqual({ state: 'error' });
    expect(fallbackAsk.brief.allClear).toBe(false);
    expect(fallbackAsk.lanes.waiting.map((item) => item.detail.ask)).toEqual(['Deploy now?']);
  });

  it('counts a chat as read once its answer settles whether it asks', () => {
    const none: ReadonlySet<string> = new Set();
    expect(asksRead(none, { a: { status: 'pending', lastSpeaker: 'agent' }, b: { status: 'error' } })).toBe(none);
    const read = asksRead(none, {
      a: { status: 'ready', lastSpeaker: 'agent', judged: true },
      b: { status: 'pending', lastSpeaker: 'operator' },
      c: { status: 'empty' },
      d: { status: 'ready', lastSpeaker: 'agent' },
    });
    expect([...read].sort()).toEqual(['a', 'b', 'c']);
    expect(asksRead(read, { a: { status: 'pending', lastSpeaker: 'agent' } })).toBe(read);
  });

  it('parked This evening the day after it was asked, it stays in Later overnight and comes back at 18:00', () => {
    const askedAt = on(26, 14);
    const chat: Session = { key: 'agent:linus:main', updatedAt: askedAt };
    const summaries = { [chat.key]: asked('Merge it or wait for CI?', askedAt) };
    const parkedAt = on(27, 17, 30);
    const key = buildBoard(input({ now: parkedAt, sessions: [chat], summaries })).lanes.waiting[0].key;
    const until = laterUntil('evening', parkedAt)!;
    expect(until).toBe(on(28, 18));
    const later = new Map([[key, { key, wake: 'time' as const, until, parkedAt }]]);

    // Past 04:00 the question is from before the working day, and Later still holds it.
    const overnight = buildBoard(input({ now: on(28, 5), sessions: [chat], summaries, later }));
    expect(overnight.lanes.waiting).toEqual([]);
    expect(overnight.later.map((entry) => entry.item.key)).toEqual([key]);

    // At 18:00 it is back, while the entry is still listed and once the server has let it go.
    for (const entries of [later, new Map()]) {
      const back = buildBoard(input({ now: until, sessions: [chat], summaries, later: entries }));
      expect(back.lanes.waiting.map((item) => item.key)).toEqual([key]);
      expect(back.later).toEqual([]);
    }
  });

  it('a dismissed question stays out while its chat is only touched, and the agent\'s next question comes up', () => {
    const askedAt = on(26, 14);
    const chat: Session = { key: 'agent:linus:main', updatedAt: askedAt };
    const summaries = { [chat.key]: asked('Merge it or wait for CI?', askedAt) };
    const dismissedAt = on(26, 15);
    const item = buildBoard(input({ now: dismissedAt, sessions: [chat], summaries })).lanes.waiting[0];
    const later = new Map([[item.key, { ...dismissRequest(item), parkedAt: dismissedAt }]]);

    // The chat's own stamp moves (a model switch, a rename) with no new message: still out.
    const touched = buildBoard(input({ now: on(26, 16), sessions: [{ ...chat, updatedAt: on(26, 15, 30) }], summaries, later }));
    expect(touched.lanes.waiting).toEqual([]);
    expect(touched.later.map((entry) => entry.item.key)).toEqual([item.key]);

    // A new question is a new item: it waits, and the dismissed one is gone with its message.
    const again = buildBoard(input({
      now: on(26, 18),
      sessions: [{ ...chat, updatedAt: on(26, 17) }],
      summaries: { [chat.key]: asked('Tag the release now?', on(26, 17)) },
      later,
    }));
    expect(again.lanes.waiting.map((entry) => entry.detail.ask)).toEqual(['Tag the release now?']);
    expect(again.later).toEqual([]);
  });

  it('parked past the three days a question waits, it stays in Later and comes back when its time comes', () => {
    // Asked Thursday 14:00, parked Sunday 10:00 until Monday 09:00: 91 hours old when it comes back.
    const askedAt = on(26, 14);
    const chat: Session = { key: 'agent:linus:main', updatedAt: askedAt };
    const summaries = { [chat.key]: asked('Merge it or wait for CI?', askedAt) };
    const parkedAt = on(29, 10);
    const key = buildBoard(input({ now: parkedAt, sessions: [chat], summaries })).lanes.waiting[0].key;
    const until = laterUntil('morning', parkedAt)!;
    expect(until).toBe(on(30, 9));
    const byTime = new Map([[key, { key, wake: 'time' as const, until, parkedAt }]]);
    const byChange = new Map([[key, { key, wake: 'change' as const, stamp: askedAt, parkedAt }]]);

    // Past three days its chat is still read, and Later still holds it.
    const pastWindow = askedAt + ASK_WINDOW_MS + HOUR;
    expect(askChatKeys([chat], pastWindow)).toEqual([]);
    for (const later of [byTime, byChange]) {
      expect(askChatKeys([chat], pastWindow, later)).toEqual([chat.key]);
      const held = buildBoard(input({ now: pastWindow, sessions: [chat], summaries, later }));
      expect(held.later.map((entry) => entry.item.key)).toEqual([key]);
      expect(held.lanes.waiting).toEqual([]);
    }

    // The woken entry (the server keeps it as long as a question waits) brings it back to Waiting.
    const back = buildBoard(input({ now: until + HOUR, sessions: [chat], summaries, later: byTime }));
    expect(back.lanes.waiting.map((item) => item.key)).toEqual([key]);
    expect(back.later).toEqual([]);
    // It then waits as long as a new question would, and no longer.
    expect(askChatKeys([chat], until + ASK_WINDOW_MS, byTime)).toEqual([chat.key]);
    expect(askChatKeys([chat], until + ASK_WINDOW_MS + 1, byTime)).toEqual([]);
  });

  it('an ordinary question still waits three days, whatever else is parked', () => {
    const askedAt = on(25, 14);
    const chat: Session = { key: 'agent:linus:main', updatedAt: askedAt };
    const other = 'asks:agent:main:main:ask:1';
    const later = new Map([[other, { key: other, wake: 'change' as const, stamp: 1, parkedAt: on(27, 9) }]]);
    expect(askChatKeys([chat], askedAt + ASK_WINDOW_MS + 1, later)).toEqual([]);
  });

  it('excludes dismissed chats past the 3-day ask window from askChatKeys', () => {
    const askedAt = on(25, 14);
    const chat: Session = { key: 'agent:linus:main', updatedAt: askedAt };
    const dismissedKey = `asks:${chat.key}:ask:${askedAt}`;
    const dismissed = new Map([
      [dismissedKey, { key: dismissedKey, wake: 'change' as const, stamp: DISMISS_STAMP, parkedAt: on(26, 9) }],
    ]);
    expect(askChatKeys([chat], askedAt + ASK_WINDOW_MS + HOUR, dismissed)).toEqual([]);
  });
});

describe('buildBoard: a question the operator is answering', () => {
  const summaries = { [TUNA.key]: asked('Should I label it?', at(12, 40)) };
  const before = buildBoard(input({ sessions: [TUNA], summaries }));
  const question = before.lanes.waiting[0];
  const answering = answeringAsks(new Map(), [[TUNA.key, 'send-1']], before.brief.decide);

  it('is held from the board when a reply goes into its chat from an item, until that reply goes', () => {
    expect([...answering]).toEqual([[TUNA.key, { item: question, send: 'send-1' }]]);
    // Nothing new: the same map, so the board does not rebuild.
    expect(answeringAsks(answering, [[TUNA.key, 'send-1']], [])).toBe(answering);
    expect(answeringAsks(answering, [[TUNA.key, 'send-1']], [question])).toBe(answering);
    expect(answeringAsks(answering, [], before.brief.decide)).toEqual(new Map());
    // A chat with no question on the board holds nothing.
    expect(answeringAsks(new Map(), [[LINUS.key, 'send-2']], before.brief.decide)).toEqual(new Map());
  });

  it('is let go for good once the agent asks something new, and the next send holds the new question', () => {
    const next = buildBoard(input({ sessions: [TUNA], summaries: { [TUNA.key]: asked('Which label, gym or park?', at(14, 50)) }, answering }));
    const newer = next.brief.decide[0];
    const released = answeringAsks(answering, [[TUNA.key, 'send-1']], next.brief.decide);
    expect([...released]).toEqual([[TUNA.key, { item: null, send: 'send-1' }]]);
    // Answered in the chat: the new question goes, and the old one does not come back.
    const answered = buildBoard(input({ sessions: [TUNA], summaries: { [TUNA.key]: { status: 'ready', text: 'Labelled it.', lastSpeaker: 'operator', lastAt: at(14, 55), judged: true } }, answering: released }));
    expect(answered.brief.decide).toEqual([]);
    expect(answeringAsks(released, [[TUNA.key, 'send-1']], answered.brief.decide)).toBe(released);
    // A second send, whatever its words, holds the question on the board now.
    expect([...answeringAsks(released, [[TUNA.key, 'send-2']], next.brief.decide)]).toEqual([[TUNA.key, { item: newer, send: 'send-2' }]]);
  });

  it('stays where it was while its chat works and its summary moves on, but does not wait', () => {
    const working = buildBoard(input({ sessions: [TUNA], summaries, busyState: { [TUNA.key]: true }, answering }));
    const done = buildBoard(input({ sessions: [TUNA], summaries: { [TUNA.key]: { status: 'ready', text: 'Labelled it.', lastSpeaker: 'agent', lastAt: at(14, 50), judged: true } }, answering }));
    for (const board of [working, done]) {
      expect(board.brief.decide).toEqual([question]);
      expect(board.lanes.waiting).toEqual([]);
      expect(board.counts.waiting).toBe(0);
      expect(board.entries.filter((entry) => entry.lane === 'waiting')).toEqual([]);
      expect(board.chats.get(TUNA.key)?.lane).not.toBe('waiting');
    }
    expect(working.chats.get(TUNA.key)?.lane).toBe('working');
    // Once the answer is in, nothing needs the operator.
    expect(done.brief.allClear).toBe(true);
    expect(headlineFor({ ...done.counts, later: 0 }, done.brief.allClear).text).toBe('Nothing needs you');
  });

  it('gives way to a new question from the agent, which waits', () => {
    const next = { [TUNA.key]: asked('Which label, gym or park?', at(14, 50)) };
    const board = buildBoard(input({ sessions: [TUNA], summaries: next, answering }));
    expect(board.lanes.waiting.map((item) => item.detail.ask)).toEqual(['Which label, gym or park?']);
    expect(board.brief.decide).toHaveLength(1);
    expect(board.counts.waiting).toBe(1);
  });
});

describe('buildBoard: Later', () => {
  const failingCron: CronJob = {
    id: 'c1',
    name: 'location-watch',
    enabled: true,
    scheduleKind: 'cron',
    schedule: '*/10 * * * *',
    payloadKind: 'agentTurn',
    lastStatus: 'error',
    lastError: 'timed out',
    lastRun: new Date(at(14, 50)).toISOString(),
  };

  it('a parked item leaves its lane: not waiting, not counted, not on the facade, and listed as Later', () => {
    const plain = buildBoard(input({ tasks: [review(), review({ id: 'r2', title: 'Second review' })] }));
    const key = plain.lanes.waiting[0].key;
    const board = buildBoard(input({
      tasks: [review(), review({ id: 'r2', title: 'Second review' })],
      later: new Map([[key, { key, wake: 'time', until: at(18), parkedAt: at(14) }]]),
    }));
    expect(board.lanes.waiting.map((item) => item.key)).not.toContain(key);
    expect(board.counts.waiting).toBe(1);
    expect(board.entries.map((entry) => entry.key)).not.toContain(key);
    expect(board.later).toEqual([expect.objectContaining({ item: expect.objectContaining({ key }), lane: 'waiting' })]);
  });

  it('when parked items are all that is left the board is all clear, and the heading says how many wait later', () => {
    const plain = buildBoard(input({ tasks: [review()] }));
    const key = plain.lanes.waiting[0].key;
    const board = buildBoard(input({ tasks: [review()], later: new Map([[key, { key, wake: 'change', parkedAt: at(14) }]]) }));
    expect(board.brief.allClear).toBe(true);
    expect(headlineFor({ ...board.counts, later: board.later.length }, board.brief.allClear).text).toBe('Nothing needs you now · 1 later');
    // Not all clear while a source has not answered: no false all clear.
    const loading = buildBoard(input({
      tasks: [review()],
      later: new Map([[key, { key, wake: 'change', parkedAt: at(14) }]]),
      sources: { tasks: LIVE, proposals: { state: 'loading' }, crons: LIVE, sessions: LIVE },
    }));
    expect(loading.brief.allClear).toBe(false);
    expect(headlineFor({ ...loading.counts, later: 1 }, loading.brief.allClear).text).toBe('1 later');
  });

  it('a failing item parks too, out of Failing and Today\'s failing', () => {
    const plain = buildBoard(input({ crons: [failingCron] }));
    // Later keeps the job, not the one failing run.
    const key = laterKeyOf(plain.lanes.failing[0]);
    expect(key).toBe('crons:c1:cron-failed');
    const board = buildBoard(input({ crons: [failingCron], later: new Map([[key, { key, wake: 'time', until: at(16), parkedAt: at(14, 55) }]]) }));
    expect(board.lanes.failing).toEqual([]);
    expect(board.failingNow).toEqual([]);
    expect(board.counts.failing).toBe(0);
    expect(board.later[0]).toMatchObject({ lane: 'failing' });
  });

  it('a failure parked for an hour holds across a newer failing run; one parked until it changes comes back', () => {
    const plain = buildBoard(input({ crons: [failingCron] }));
    const item = plain.lanes.failing[0];
    const key = laterKeyOf(item);
    const rerun = { ...failingCron, lastRun: new Date(at(14, 58)).toISOString() };
    const byTime = buildBoard(input({ crons: [rerun], later: new Map([[key, { key, wake: 'time' as const, until: at(16), parkedAt: at(14, 55) }]]) }));
    expect(byTime.lanes.failing).toEqual([]);
    expect(byTime.later[0].item.key).not.toBe(item.key);
    const byChange = buildBoard(input({ crons: [rerun], later: new Map([[key, { key, wake: 'change' as const, stamp: plain.stampOf(item), parkedAt: at(14, 55) }]]) }));
    expect(byChange.lanes.failing).toHaveLength(1);
    expect(byChange.later).toEqual([]);
  });

  it('wakes by time once the time has come', () => {
    const plain = buildBoard(input({ tasks: [review()] }));
    const key = plain.lanes.waiting[0].key;
    const later = new Map([[key, { key, wake: 'time' as const, until: NOW, parkedAt: at(14) }]]);
    expect(buildBoard(input({ tasks: [review()], later })).lanes.waiting.map((item) => item.key)).toEqual([key]);
  });

  it('wakes by change once the task or its thread moves past what it was when parked', () => {
    const plain = buildBoard(input({ tasks: [review()] }));
    const key = plain.lanes.waiting[0].key;
    const stamp = plain.stampOf(plain.lanes.waiting[0]);
    expect(stamp).toBe(at(13));
    const later = new Map([[key, { key, wake: 'change' as const, stamp, parkedAt: at(14) }]]);
    expect(buildBoard(input({ tasks: [review()], later })).later).toHaveLength(1);
    // The task was updated after it was parked: back on the board.
    const moved = buildBoard(input({ tasks: [review({ updatedAt: at(14, 30) })], later }));
    expect(moved.later).toEqual([]);
    expect(moved.lanes.waiting.map((item) => item.key)).toEqual([key]);
  });

  it('a parked agent question does not mark its chat waiting', () => {
    const summaries = { [TUNA.key]: asked('Should I label it?', at(12, 40)) };
    const plain = buildBoard(input({ sessions: [TUNA], summaries }));
    const key = plain.lanes.waiting[0].key;
    const board = buildBoard(input({ sessions: [TUNA], summaries, later: new Map([[key, { key, wake: 'change', stamp: at(12, 40), parkedAt: at(14) }]]) }));
    expect(board.lanes.waiting).toEqual([]);
    expect(board.chats.get(TUNA.key)?.lane).not.toBe('waiting');
  });
});

describe('buildBoard: a failed run is a failure everywhere', () => {
  const FAILED_RUN: Session = {
    key: 'agent:linus:subagent:push',
    label: 'Wire web push',
    spawnedBy: 'agent:linus:main',
    status: 'failed',
    startedAt: at(13),
    endedAt: at(13, 40),
    updatedAt: at(13, 40),
    lastRunError: 'Rate limited by the provider',
  };
  const dayOf = (board: ReturnType<typeof buildBoard>, sessions: Session[]) => buildDay({
    now: NOW,
    tasks: [],
    crons: [],
    cronRuns: {},
    sessions,
    agentStatus: {},
    busyState: {},
    chatStates: board.chats,
    failingItems: board.failingNow,
    agentNames: new Map([['linus', 'Linus']]),
    sources: { tasks: LIVE, crons: LIVE, cronRuns: LIVE, sessions: LIVE },
  });

  it('judges it from the run\'s end: counted failing once, with its error, lighting its hour, and out of Working', () => {
    const sessions = [LINUS, LINUS_RUN_A, FAILED_RUN];
    const board = buildBoard(input({ sessions }));
    expect(board.lanes.failing.map((item) => [item.kind, item.title, item.detail.error, item.updatedAt])).toEqual([
      ['session-failed', 'Wire web push', 'Rate limited by the provider', at(13, 40)],
    ]);
    expect(board.lanes.failing[0].key).toBe(`sessions:${FAILED_RUN.key}:session-failed:${at(13, 40)}`);
    expect(board.counts.failing).toBe(1);
    expect(headlineFor({ ...board.counts, later: 0 }, board.brief.allClear).text).toBe('1 failing · 1 working');
    // Each item appears once: one entry, in the failing lane.
    expect(board.entries.filter((entry) => entry.sessionKey === FAILED_RUN.key).map((entry) => entry.lane)).toEqual(['failing']);
    expect(board.chats.get(FAILED_RUN.key)?.lane).toBe('failing');

    // Failed runs do not appear as active working slots; only LINUS_RUN_A runs in Working slots.
    const slotsBoard = buildWorkingSlots({
      brief: board.brief,
      sessions,
      agentStatus: {},
      busyState: {},
      agentNames: new Map([['linus', 'Linus']]),
    });
    expect(slotsBoard.slotCount).toBe(1);
    expect(slotsBoard.groups[0]?.slots.map((s) => s.sessionKey)).toEqual([LINUS_RUN_A.key]);

    // On desktop it leaves its nested place under Working; Today still lights it red.
    const day = dayOf(board, sessions);
    const { working, earlier } = splitDeskChats(day.chats);
    expect(flattenChats([...working, ...earlier]).map((row) => row.key)).not.toContain(FAILED_RUN.key);
    expect(flattenChats(day.chats).find((row) => row.key === FAILED_RUN.key)).toMatchObject({ failed: true, turn: 'failing' });
  });

  it('a run the operator stopped, a run that failed more than seven days ago and one running again are not failing', () => {
    // A stop that left error text behind is still a stop.
    const stopped: Session = { ...FAILED_RUN, status: 'killed', lastRunError: 'Stopped by operator' };
    const eightDaysAgo = at(13) - 8 * 24 * 60 * 60_000;
    const old: Session = { ...FAILED_RUN, key: 'agent:linus:subagent:old', startedAt: eightDaysAgo - 60_000, endedAt: eightDaysAgo, updatedAt: eightDaysAgo };
    const again: Session = { ...FAILED_RUN, key: 'agent:linus:subagent:again', status: 'running', hasActiveRun: true };
    const board = buildBoard(input({ sessions: [LINUS, stopped, old, again] }));
    expect(board.lanes.failing).toEqual([]);
    expect(board.counts.failing).toBe(0);
    const day = dayOf(board, [LINUS, stopped, old, again]);
    expect(flattenChats(day.chats).find((row) => row.key === stopped.key)).toMatchObject({ failed: false, end: { status: 'killed', failed: false } });
  });

  it('lists a failed main chat after a reload, and counts what the agents list and the status bar count', () => {
    // It failed last night, and this page was opened this morning.
    const main: Session = { ...LINUS, status: 'failed', startedAt: at(1), endedAt: at(2), updatedAt: at(2), lastRunError: 'Rate limited by the provider' };
    const sessions = [main, FAILED_RUN];
    const board = buildBoard(input({ sessions }));
    expect(board.lanes.failing.map((item) => item.detail.sessionKey)).toEqual([LINUS.key, FAILED_RUN.key]);
    expect(board.counts.failing).toBe(sessions.filter((session) => sessionPaneState(session, {}) === 'error').length);
    expect(sessions.map((session) => sessionPaneState(session, {}))).toEqual(['error', 'error']);
    expect(board.chats.get(LINUS.key)?.lane).toBe('failing');
    // Nothing of it goes to the day's work: what failed is not done.
    expect(board.lanes.done).toEqual([]);
  });

  it('a live error this page saw and the listed end are one item', () => {
    const main: Session = { ...LINUS, startedAt: at(13), updatedAt: at(13, 40) };
    const live = buildBoard(input({
      sessions: [{ ...main, status: undefined, endedAt: undefined }],
      agentStatus: { [LINUS.key]: { status: 'ERROR', since: at(13, 41) } as never },
    }));
    const listed = buildBoard(input({ sessions: [{ ...main, status: 'failed', endedAt: at(13, 40) }] }));
    expect(live.lanes.failing).toHaveLength(1);
    expect(live.lanes.failing.map((item) => item.key)).toEqual(listed.lanes.failing.map((item) => item.key));
  });

  it('a task\'s run speaks through its task: a newer run settles an older failed one', () => {
    const older: Session = { ...FAILED_RUN, key: 'agent:linus:subagent:kb1', label: 'kb-t1-1795856400000' };
    const task: KanbanTask = {
      ...review(),
      id: 't1',
      title: 'Wire web push',
      status: 'in-progress',
      run: { sessionKey: 'agent:linus:subagent:kb2', startedAt: at(14), endedAt: at(14, 30), status: 'done' },
    };
    const board = buildBoard(input({ sessions: [LINUS, older], tasks: [task] }));
    expect(board.lanes.failing).toEqual([]);
  });

  it('leaves Failing when marked seen or parked, and a parked one is not listed again under Working', () => {
    const sessions = [LINUS, FAILED_RUN];
    const first = buildBoard(input({ sessions }));
    const item = first.lanes.failing[0];

    const seen = buildBoard(input({ sessions, seen: new Set([item.key]) }));
    expect(seen.lanes.failing).toEqual([]);
    expect(seen.counts.failing).toBe(0);

    const key = laterKeyOf(item);
    const parked = buildBoard(input({ sessions, later: new Map([[key, { key, wake: 'time', until: NOW + HOUR, parkedAt: NOW }]]) }));
    expect(parked.lanes.failing).toEqual([]);
    expect(parked.later.map((entry) => entry.item.key)).toEqual([item.key]);
    const day = dayOf(parked, sessions);
    expect(flattenChats(day.chats).find((row) => row.key === FAILED_RUN.key)).toMatchObject({ failed: false, parked: true });
    const { working, earlier } = splitDeskChats(day.chats);
    expect(flattenChats([...working, ...earlier]).map((row) => row.key)).not.toContain(FAILED_RUN.key);
  });
});

describe('buildBoard: awaitingSessions (F16)', () => {
  it('does not count an ask_user-blocked live session as working (F16)', () => {
    const kimAwaiting: Session = {
      key: 'agent:kim:main',
      identityName: 'Kim',
      hasActiveRun: true,
      updatedAt: NOW - 60_000,
    };
    const board = buildBoard({
      ...input({ sessions: [kimAwaiting] }),
      awaitingSessions: new Set(['agent:kim:main']),
    });
    expect(board.counts.working).toBe(0);
    expect(board.chats.get('agent:kim:main')?.lane).not.toBe('working');
  });

  it('does not classify a terminal failed session with stale hasActiveRun as working in buildDay (F14)', () => {
    const staleFailed: Session = {
      key: 'agent:forge:subagent:crashed',
      identityName: 'Forge',
      status: 'failed',
      hasActiveRun: true,
      updatedAt: NOW - 180_000,
    };
    const day = buildDay({
      now: NOW,
      tasks: [],
      crons: [],
      cronRuns: {},
      sessions: [staleFailed],
      agentStatus: {},
      busyState: {},
      chatStates: new Map(),
      agentNames: new Map(),
      summaries: {},
      failingItems: [],
      sources: { tasks: LIVE, crons: LIVE, cronRuns: LIVE, sessions: LIVE },
    });
    const row = day.chats.find((c) => c.key === staleFailed.key);
    expect(row?.turn).not.toBe('working');
  });
});
