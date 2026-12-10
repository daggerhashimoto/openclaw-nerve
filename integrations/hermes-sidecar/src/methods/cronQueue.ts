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
 *
 * A call that has waited `maxWaitMs` without starting is refused, retryable, and never starts: its
 * caller may have given up by then (Nerve's server waits 10 s for a gateway call,
 * server/lib/gateway-rpc.ts DEFAULT_TIMEOUT_MS), and a write it believes failed must not be made
 * after. The protocol carries no deadline, so the limit is the sidecar's own. A call that has
 * started is not stopped: its writes may already be on their way to Hermes.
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
  private readonly maxWaitMs: number;

  constructor(options: { maxKeys?: number; maxWaiting?: number; maxWaitMs?: number } = {}) {
    this.maxKeys = options.maxKeys ?? 256;
    this.maxWaiting = options.maxWaiting ?? 16;
    this.maxWaitMs = options.maxWaitMs ?? Infinity;
  }

  /** Jobs with a call running or waiting. */
  get size(): number {
    return this.slots.size;
  }

  /** Calls running or waiting for one job. */
  waitingFor(jobId: string): number {
    return this.slots.get(jobId)?.waiting ?? 0;
  }

  /**
   * Run `fn` after every call queued before it for the same job has settled, however it settled.
   * Refused, without `fn` running, when that takes longer than `maxWaitMs`.
   */
  async run<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    let slot = this.slots.get(jobId);
    if (!slot) {
      if (this.slots.size >= this.maxKeys) throw busy();
      slot = { tail: Promise.resolve(), waiting: 0 };
      this.slots.set(jobId, slot);
    }
    if (slot.waiting >= this.maxWaiting) throw busy();
    const held = slot;
    held.waiting += 1;
    const before = held.tail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    // `before` never rejects: each link is a promise this class resolves
    held.tail = before.then(() => mine);
    const finish = () => {
      release();
      held.waiting -= 1;
      if (held.waiting === 0 && this.slots.get(jobId) === held) this.slots.delete(jobId);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const turn = await new Promise<'go' | 'expired'>((resolve) => {
      void before.then(() => resolve('go'));
      if (Number.isFinite(this.maxWaitMs)) timer = setTimeout(() => resolve('expired'), this.maxWaitMs);
    });
    if (timer) clearTimeout(timer);
    if (turn === 'expired') {
      // Given up without starting; the calls queued after it still wait for the ones before it
      void before.then(finish);
      throw expired();
    }
    try {
      return await fn();
    } finally {
      finish();
    }
  }
}

function busy(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'Too many changes to this job are waiting; try again in a moment.', { retryable: true });
}

function expired(): MethodError {
  return new MethodError(ErrorCodes.UNAVAILABLE, 'Another change to this job took too long, so this one was not started. Nothing was sent to Hermes; try again.', { retryable: true });
}
