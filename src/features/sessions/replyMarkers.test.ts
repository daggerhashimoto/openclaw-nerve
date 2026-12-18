import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import { ReplyTurns, replyIndex } from './replyMarkers';

describe('ReplyTurns', () => {
  it('treats the same id on both streams as one reply, in either order', () => {
    for (const order of [['chat', 'lifecycle'], ['lifecycle', 'chat']] as const) {
      const turns = new ReplyTurns();
      expect(turns.complete('run', order[0], {}).repeated).toBe(false);
      turns.read('run');
      expect(turns.complete('run', order[1], {})).toMatchObject({ repeated: true, turn: { read: true, finished: 'both' } });
    }
  });

  it('never pairs different ids by timing alone, so an unseen reply is never hidden', () => {
    const turns = new ReplyTurns();
    turns.start('a-chat', 0, 40000);
    turns.complete('a-chat', 'chat', { replyAt: 43000 });
    turns.read('a-chat');
    // Its lifecycle end, or the next run whose start was missed: without the gateway's link, unknown.
    const end = turns.complete('a-life', 'lifecycle', { endedAt: 44000 });
    expect(end).toMatchObject({ repeated: false, turn: { runIds: ['a-life'] } });
    expect(end.turn.read).toBeUndefined();
  });

  it('pairs ids the gateway links, before or after either completion, and keeps the read', () => {
    const before = new ReplyTurns();
    before.link('a-life', 'a-chat');
    before.complete('a-chat', 'chat', { replyAt: 43000 });
    before.read('a-chat');
    expect(before.complete('a-life', 'lifecycle', { endedAt: 44000 })).toMatchObject({ repeated: true, turn: { read: true } });

    const after = new ReplyTurns();
    after.complete('a-chat', 'chat', { replyAt: 43000 });
    after.read('a-chat');
    after.complete('a-life', 'lifecycle', { endedAt: 44000 });
    const merged = after.link('a-life', 'a-chat');
    expect(merged).toMatchObject({ read: true, finished: 'both', replyAt: 43000, endedAt: 44000 });
    expect(merged!.runIds.sort()).toEqual(['a-chat', 'a-life']);
    expect(after.complete('a-life', 'lifecycle', {})).toMatchObject({ repeated: true, turn: { read: true } });
  });

  it('does not let a link to one reply touch another', () => {
    const turns = new ReplyTurns();
    turns.complete('a-chat', 'chat', { replyAt: 43000 });
    turns.read('a-chat');
    turns.complete('b-chat', 'chat', { replyAt: 48000 });
    turns.link('b-life', 'b-chat');
    const end = turns.complete('b-life', 'lifecycle', {});
    expect(end.repeated).toBe(true);
    expect(end.turn.read).toBeFalsy();
  });

  it('bounds history by the gateway start of the run, also through a link', () => {
    const turns = new ReplyTurns();
    turns.start('b-life', 0, 45000);
    turns.link('b-life', 'b-chat');
    expect(turns.complete('b-chat', 'chat', {}).turn.earliestReplyAt).toBe(45000);
  });

  it('falls back to the last gateway time, never the client clock', () => {
    const turns = new ReplyTurns();
    turns.complete('a', 'chat', { replyAt: 43000 });
    expect(turns.complete('b', 'lifecycle', {}).turn.earliestReplyAt).toBe(43001);
    turns.start('c', 50000, undefined);
    expect(turns.complete('c', 'chat', {}).turn.earliestReplyAt).toBe(50001);
  });

  it('forgets the start of a run that was aborted', () => {
    const turns = new ReplyTurns();
    turns.start('a', 0, 40000);
    turns.cancel('a');
    turns.complete('z', 'chat', { replyAt: 30000 });
    expect(turns.complete('a', 'chat', {}).turn.earliestReplyAt).toBe(30001);
  });

  it('forgets the links of replies it no longer keeps, and of runs that never completed', () => {
    const turns = new ReplyTurns();
    for (let i = 0; i < 9; i += 1) {
      turns.link(`life-${i}`, `chat-${i}`);
      turns.link(`life-${i}`, `chat-${i}`);
      turns.complete(`chat-${i}`, 'chat', { replyAt: 1000 + i });
    }
    // The oldest reply dropped out with its link: its other id is a new reply again.
    expect(turns.complete('life-0', 'lifecycle', {}).repeated).toBe(false);
    expect(turns.complete('life-8', 'lifecycle', {}).repeated).toBe(true);
    for (let i = 0; i < 200; i += 1) turns.link(`orphan-${i}`, `orphan-chat-${i}`);
    expect(turns.complete('orphan-0', 'lifecycle', {}).repeated).toBe(false);
    expect((turns as unknown as { links: Map<string, unknown> }).links.size).toBeLessThanOrEqual(64 + 2);
  });

  it('owes a marker to an unread reply only, and hands each out once', () => {
    const turns = new ReplyTurns();
    turns.complete('a', 'chat', {});
    turns.complete('b', 'chat', {});
    turns.read('a');
    turns.owe('a');
    turns.owe('b');
    expect(turns.takeOwed()?.runIds).toEqual(['b']);
    expect(turns.takeOwed()).toBeUndefined();
  });

  it('keeps every reply still owed a marker when more replies arrive', () => {
    const turns = new ReplyTurns();
    // As SessionContext does it: the shown reply is owed only after the next one completes.
    for (let i = 1; i <= 12; i += 1) {
      turns.complete(`r${i}`, 'chat', { replyAt: 1000 + i }, i > 1 ? `r${i - 1}` : undefined);
      if (i > 1) turns.owe(`r${i - 1}`);
    }
    turns.read('r12');
    const back: string[] = [];
    for (let owed = turns.takeOwed(); owed; owed = turns.takeOwed()) back.push(owed.runIds[0]);
    expect(back).toEqual(['r11', 'r10', 'r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r3', 'r2', 'r1']);
  });

  it('keeps the last gateway time when an untimed notice follows it', () => {
    const turns = new ReplyTurns();
    turns.complete('a', 'chat', { replyAt: 43000 });
    turns.complete('b', 'lifecycle', {});
    expect(turns.complete('c', 'chat', {}).turn.earliestReplyAt).toBe(43001);
  });

  it('applies the linked run start to a turn that completed before the link', () => {
    const turns = new ReplyTurns();
    turns.complete('z', 'chat', { replyAt: 30000 });
    turns.start('a-life', 0, 40000);
    expect(turns.complete('a-chat', 'chat', {}).turn.earliestReplyAt).toBe(30001);
    expect(turns.link('a-life', 'a-chat')?.earliestReplyAt).toBe(40000);
  });

  it('keeps a read reply read after it leaves the cache of recent turns', () => {
    const turns = new ReplyTurns();
    turns.link('a-life', 'a-chat');
    turns.complete('a-chat', 'chat', { replyAt: 1000 });
    turns.read('a-chat');
    for (let i = 0; i < 12; i += 1) turns.complete(`run-${i}`, 'chat', { replyAt: 2000 + i });
    expect(turns.complete('a-chat', 'chat', {}).turn.read).toBe(true);
    expect(turns.complete('a-life', 'lifecycle', {}).turn.read).toBe(true);
    expect(turns.complete('never-seen', 'lifecycle', {}).turn.read).toBeFalsy();
  });
});

describe('replyIndex', () => {
  const row = (text: string, at: number, extra: Partial<ChatMsg> = {}): ChatMsg =>
    ({ role: 'assistant', rawText: text, html: '', timestamp: new Date(at), ...extra });

  it('finds a reply surfaced again without words by its id or exact time, never a newer row', () => {
    const user = (text: string, at: number): ChatMsg => ({ role: 'user', rawText: text, html: '', timestamp: new Date(at) });
    const owed = { runId: 'a-life', runIds: ['a-life', 'a-chat'], received: 60000, preview: '', replyAt: 43000, earliestReplyAt: 40000 };
    const later = [user('Next', 45000), row('Posted', 46000, { delivered: true }), row('Second', 48000, { terminalRunId: 'b' })];
    expect(replyIndex([user('First?', 39000), row('First', 43000), ...later], owed)).toBe(1);
    expect(replyIndex([user('First?', 39000), row('First', 43000, { terminalRunId: 'a-chat' }), ...later], owed)).toBe(1);
    // Neither id nor time known on the row: no guess at a newer one.
    expect(replyIndex([user('First?', 39000), row('First', 42000), ...later], { ...owed, replyAt: undefined })).toBe(-1);
  });

  it('finds a surfaced reply with no reply time only inside its own run, never a newer row', () => {
    const user = (text: string, at: number): ChatMsg => ({ role: 'user', rawText: text, html: '', timestamp: new Date(at) });
    const rows = [user('First?', 39000), row('First', 43000), user('Next', 45000), row('Second', 48000)];
    const owed = { runId: 'a-life', runIds: ['a-life'], received: 60000, preview: '', surfaced: true, earliestReplyAt: 40000 };
    expect(replyIndex(rows, { ...owed, endedAt: 44000 })).toBe(1);
    // An untimed end leaves no upper bound: no window at all.
    expect(replyIndex(rows, owed)).toBe(-1);
    // A numbered row of another run inside the window makes the match ambiguous.
    expect(replyIndex([...rows.slice(0, 1), row('Other', 42000, { terminalRunId: 'x' }), ...rows.slice(1)], { ...owed, endedAt: 44000 })).toBe(-1);
  });

  it('prefers the exact run id over a later delivered post with the same words', () => {
    const marker = { runId: 'run', received: 60000, preview: 'Ready', replyAt: 43000 };
    const rows = [row('Ready', 43000, { terminalRunId: 'run' }), row('Ready', 44000, { delivered: true })];
    expect(replyIndex(rows, marker)).toBe(0);
    expect(replyIndex([row('Ready', 44000, { delivered: true })], marker)).toBe(-1);
  });
});
