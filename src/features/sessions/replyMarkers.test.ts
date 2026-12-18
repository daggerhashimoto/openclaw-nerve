import { describe, expect, it } from 'vitest';
import { ReplyTurns } from './replyMarkers';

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
});
