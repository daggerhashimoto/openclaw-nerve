import { describe, expect, it } from 'vitest';
import { ReplyTurns } from './replyMarkers';

describe('ReplyTurns', () => {
  it('assigns an end-only notice to the last reply at or before the end', () => {
    const turns = new ReplyTurns();
    turns.complete('a-chat', 'chat', { replyAt: 43000 });
    turns.complete('b-chat', 'chat', { replyAt: 48000 });
    const end = turns.complete('b-life', 'lifecycle', { endedAt: 48000 });
    expect(end?.turn.runIds).toEqual(['b-chat', 'b-life']);
    expect(turns.complete('a-life', 'lifecycle', { endedAt: 44000 })).toBeUndefined();
    expect(turns.complete('b-chat', 'chat', {})?.turn.runIds).toEqual(['b-chat', 'b-life']);
  });

  it('records the first reply time even if the bare chat marker was already read', () => {
    const turns = new ReplyTurns();
    turns.complete('a-chat', 'chat', {});
    turns.read('a-chat');
    turns.complete('a-chat', 'chat', { replyAt: 43000 });
    turns.complete('a-chat', 'chat', { replyAt: 49000 });
    expect(turns.complete('a-life', 'lifecycle', { endedAt: 44000 })).toBeUndefined();
    expect(turns.complete('a-life', 'lifecycle', {})).toBeUndefined();
  });

  it('never consumes a live chat for an end-only notice even without a prior gateway bound', () => {
    const turns = new ReplyTurns();
    turns.start('b-chat', 'chat', 0);
    turns.complete('a-life', 'lifecycle', { endedAt: 44000 });
    turns.read('a-life');
    const final = turns.complete('b-chat', 'chat', { replyAt: 48000 });
    expect(final?.turn).toMatchObject({ startedBy: 'chat', runIds: ['b-chat'] });
  });

  it('does not overwrite a newer chat marker with a known delayed lifecycle end', () => {
    const turns = new ReplyTurns();
    turns.start('a-life', 'lifecycle', 0, 40000);
    turns.complete('b-chat', 'chat', { replyAt: 48000 });
    const marker = { runId: 'b-chat', preview: 'Second answer', received: 50000, replyAt: 48000 };
    expect(turns.complete('a-life', 'lifecycle', { endedAt: 44000 }, marker)).toBeUndefined();
    expect(turns.complete('b-chat', 'chat', {})?.turn.runIds).toEqual(['b-chat']);
  });

  it('keeps the lifecycle start when a chat final falls outside its interval', () => {
    const turns = new ReplyTurns();
    turns.start('b-life', 'lifecycle', 0, 45000);
    turns.complete('a-chat', 'chat', { replyAt: 49000 });
    turns.read('a-chat');
    const end = turns.complete('b-life', 'lifecycle', { endedAt: 48000 });
    expect(end?.turn).toMatchObject({ startedAt: 45000, runIds: ['b-life'] });
  });
});
