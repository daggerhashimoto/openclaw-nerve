/**
 * The per-job queue of src/methods/cronQueue.ts: calls for one job run one after another, whatever
 * each one's outcome; other jobs are not held up; the queue stays bounded.
 */
import { describe, expect, it } from 'vitest';
import { JobQueue } from '../../src/methods/cronQueue.js';

function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

describe('JobQueue', () => {
  it('runs one job\'s calls in order, each after the one before has settled, failed ones too', async () => {
    const queue = new JobQueue();
    const order: string[] = [];
    const first = gate();
    const a = queue.run('j1', async () => { order.push('a start'); await first.wait; order.push('a end'); throw new Error('a failed'); });
    const b = queue.run('j1', async () => { order.push('b'); return 'b done'; });
    const other = queue.run('j2', async () => { order.push('other'); return 'other done'; });
    await expect(other).resolves.toBe('other done');
    expect(order).toEqual(['a start', 'other']);
    first.open();
    await expect(a).rejects.toThrow('a failed');
    await expect(b).resolves.toBe('b done');
    expect(order).toEqual(['a start', 'other', 'a end', 'b']);
    expect(queue.size).toBe(0);
  });

  it('refuses a call that waited too long, without starting it, and keeps the order of the rest', async () => {
    const queue = new JobQueue({ maxWaitMs: 40 });
    const order: string[] = [];
    const hold = gate();
    const first = queue.run('j1', async () => { order.push('first'); await hold.wait; return 'first done'; });
    let started = false;
    const late = queue.run('j1', async () => { started = true; return 'late'; });
    await expect(late).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true, message: expect.stringMatching(/was not started\. Nothing was sent to Hermes/) });
    // Queued after the expired one: it still waits for the first, then runs
    const third = queue.run('j1', async () => { order.push('third'); return 'third done'; });
    expect(queue.waitingFor('j1')).toBe(3);
    hold.open();
    await expect(first).resolves.toBe('first done');
    await expect(third).resolves.toBe('third done');
    expect(started).toBe(false);
    expect(order).toEqual(['first', 'third']);
    expect(queue.size).toBe(0);
    // A call whose turn comes at once is never refused
    await expect(new JobQueue({ maxWaitMs: 0 }).run('j2', async () => 'now')).resolves.toBe('now');
  });

  it('refuses a call past its bounds, as busy, and takes calls again once they clear', async () => {
    const queue = new JobQueue({ maxKeys: 2, maxWaiting: 2 });
    const hold = gate();
    const held = [queue.run('j1', () => hold.wait), queue.run('j1', () => hold.wait), queue.run('j2', () => hold.wait)];
    await expect(queue.run('j1', async () => 1)).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    await expect(queue.run('j3', async () => 1)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    hold.open();
    await Promise.all(held);
    expect(queue.size).toBe(0);
    await expect(queue.run('j3', async () => 3)).resolves.toBe(3);
  });
});
