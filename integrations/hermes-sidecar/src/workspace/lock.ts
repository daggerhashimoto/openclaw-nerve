/**
 * Hermes' lock on a memory file, taken from Node.
 *
 * Hermes changes MEMORY.md and USER.md only while it holds an exclusive `flock` on a lock file beside
 * them (`MEMORY.md.lock`), reading the file again under the lock and replacing it atomically
 * (tools/memory_tool_store.py:260-303 `_file_lock`, :355-403 `_mutate`): a write from an older read
 * would drop what another writer added meanwhile (:715-721). The sidecar must hold the same lock
 * while it reads, merges and replaces the file, or the two would lose each other's entries.
 *
 * Node has no `flock`, and the sidecar takes no native dependency, so a tiny Python process holds it:
 * it opens the lock file as Hermes does (O_CREAT | O_NOFOLLOW, 0600, fchmod 0600), takes LOCK_EX
 * (polling with LOCK_NB until the deadline), prints `locked`, and keeps the lock until its stdin
 * closes, which happens when the sidecar releases it or exits. Python is there wherever Hermes runs,
 * and its `fcntl.flock` is the call Hermes makes. The interpreter is a setting.
 */
import { spawn, type ChildProcess } from 'node:child_process';

const HOLDER = `import os,sys,time,fcntl
p,t=sys.argv[1],float(sys.argv[2])
fd=os.open(p,os.O_RDWR|os.O_CREAT|getattr(os,'O_NOFOLLOW',0),0o600)
try:
 os.fchmod(fd,0o600)
except OSError:
 pass
end=time.monotonic()+t
while True:
 try:
  fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
  break
 except (BlockingIOError,InterruptedError):
  if time.monotonic()>=end:
   sys.stdout.write('timeout\\n');sys.stdout.flush();sys.exit(3)
  time.sleep(0.02)
sys.stdout.write('locked\\n');sys.stdout.flush()
sys.stdin.buffer.read()
`;

export class LockError extends Error {
  /** `busy`: another writer held the lock past the deadline. `unavailable`: no lock could be taken at all. */
  readonly kind: 'busy' | 'unavailable';
  constructor(kind: 'busy' | 'unavailable', message: string) {
    super(message);
    this.name = 'LockError';
    this.kind = kind;
  }
}

export interface HeldLock {
  /** Whether the lock is still held (its holder has not died): checked right before the file is replaced. */
  held(): boolean;
  /** Release it; resolves once the holder has exited (the lock is free). */
  release(): Promise<void>;
}

export interface FileLocker {
  acquire(lockPath: string, timeoutMs: number): Promise<HeldLock>;
  /** Stop every holder still running (shutdown); their locks are freed. */
  close(): void;
}

/** How long a holder gets to exit once released, before it is killed (the lock is freed either way). */
const EXIT_GRACE_MS = 2_000;
/** Extra time for the interpreter to start, on top of the lock deadline. */
const START_GRACE_MS = 5_000;

/** The locker that runs `python` (a name on PATH or an absolute path) as the holder. */
export function pythonLocker(python: string): FileLocker {
  const holders = new Set<ChildProcess>();
  let closed = false;

  const stop = (child: ChildProcess) => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };

  return {
    acquire(lockPath, timeoutMs) {
      if (closed) return Promise.reject(new LockError('unavailable', 'the sidecar is shutting down'));
      return new Promise<HeldLock>((resolve, reject) => {
        let child: ChildProcess;
        try {
          child = spawn(python, ['-I', '-S', '-c', HOLDER, lockPath, String(Math.max(0, timeoutMs) / 1000)], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { PATH: process.env.PATH ?? '' },
            windowsHide: true,
          });
        } catch {
          reject(new LockError('unavailable', 'the Python interpreter for the memory lock could not be started'));
          return;
        }
        holders.add(child);
        let settled = false;
        let output = '';
        const exited = new Promise<void>((done) => child.once('close', () => done()));
        const fail = (err: LockError) => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          stop(child);
          reject(err);
        };
        const guard = setTimeout(() => fail(new LockError('busy', 'timed out waiting for Hermes\' memory lock')), timeoutMs + START_GRACE_MS);
        child.stdin?.on('error', () => {});
        child.stderr?.resume();
        child.stdout?.on('data', (chunk: Buffer) => {
          if (settled) return;
          output = (output + chunk.toString('utf8')).slice(0, 64);
          if (output.startsWith('locked\n')) {
            settled = true;
            clearTimeout(guard);
            let released: Promise<void> | null = null;
            resolve({
              held: () => released === null && child.exitCode === null && child.signalCode === null,
              release: () => {
                released ??= (async () => {
                  child.stdin?.end();
                  const kill = setTimeout(() => stop(child), EXIT_GRACE_MS);
                  await exited;
                  clearTimeout(kill);
                })();
                return released;
              },
            });
          } else if (output.startsWith('timeout\n')) {
            fail(new LockError('busy', 'timed out waiting for Hermes\' memory lock'));
          }
        });
        child.once('error', () => fail(new LockError('unavailable', 'the Python interpreter for the memory lock could not be started')));
        child.once('close', () => {
          holders.delete(child);
          fail(new LockError('unavailable', 'the memory lock could not be taken'));
        });
      });
    },
    close() {
      closed = true;
      for (const child of holders) stop(child);
    },
  };
}

/** Whether `python` runs and has `fcntl` (startup check; never throws). */
export function probePython(python: string, timeoutMs = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(python, ['-I', '-S', '-c', 'import fcntl'], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '' }, windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}
