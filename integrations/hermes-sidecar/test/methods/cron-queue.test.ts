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
