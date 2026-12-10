/**
 * One job's writes from this sidecar, one at a time.
 *
 * `cron.update` and `cron.run` each read a job and decide from what they read: a run is refused for
 * a paused job, because Hermes' run-now resumes it (cron/jobs.py:2234-2239); a switch is sent only
 * when the job's state differs. Two such calls on one job that overlap can each act on a read the
 * other has made stale: a run that read the job enabled, then sent its run-now after a pause had
 * landed, would undo that pause. Hermes' API offers no condition on a write to close this, so the
 * sidecar runs every read-decide-write sequence for one job, from its read to its last write, after
 * the one before it. Writers outside the sidecar (Hermes' own apps, its CLI, another sidecar) are
 * not covered.
 *
 * Bounded: a job's queue drops its entry once empty; past `maxWaiting` calls on one job, or
 * `maxKeys` jobs at once, a call is refused as busy rather than queued.
 */
import { ErrorCodes, MethodError } from '../protocol/frames.js';

interface Slot {
  tail: Promise<void>;
  waiting: number;
}

export class JobQueue {
  private readonly slots = new Map<string, Slot>();
  private readonly maxKeys: number;
  private readonly maxWaiting: number;

  constructor(options: { maxKeys?: number; maxWaiting?: number } = {}) {
    this.maxKeys = options.maxKeys ?? 256;
    this.maxWaiting = options.maxWaiting ?? 16;
  }

  /** Jobs with a call running or waiting. */
  get size(): number {
    return this.slots.size;
  }

  /** Run `fn` after every call queued before it for the same job has settled, however it settled. */
  async run<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    let slot = this.slots.get(jobId);
    if (!slot) {
      if (this.slots.size >= this.maxKeys) throw busy();
      slot = { tail: Promise.resolve(), waiting: 0 };
      this.slots.set(jobId, slot);
    }
    if (slot.waiting >= this.maxWaiting) throw busy();
    slot.waiting += 1;
    const before = slot.tail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    // `before` never rejects: each link is a promise this class resolves
    slot.tail = before.then(() => mine);
    try {
      await before;
      return await fn();
    } finally {
      release();
      slot.waiting -= 1;
      if (slot.waiting === 0 && this.slots.get(jobId) === slot) this.slots.delete(jobId);
    }
  }
}

function busy(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'Too many changes to this job are waiting; try again in a moment.', { retryable: true });
}
