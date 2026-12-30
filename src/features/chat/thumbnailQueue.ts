// The attachment route shares a sliding window with other API calls. A 429
// pauses the whole queue, not just the picture that happened to get it.
export function createThumbnailQueue() {
  const pending = new Set<() => void>();
  let active = 0;
  let resumeAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function drain() {
    clearTimeout(timer);
    while (pending.size && active < 2) {
      const delay = resumeAt - Date.now();
      if (delay > 0) {
        timer = setTimeout(drain, Math.min(delay, 2_147_483_647));
        return;
      }
      const next = pending.values().next().value!;
      pending.delete(next);
      active++;
      next();
    }
  }

  return function request(src: string, signal: AbortSignal, waiting: () => void): Promise<Blob | null> {
    return new Promise((resolve, reject) => {
      let retries = 0;
      function cancel() {
        pending.delete(start);
        drain();
        reject(signal.reason);
      }
      function enqueue() {
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        pending.add(start);
        drain();
      }
      async function load() {
        const response = await fetch(src, { signal, mode: 'same-origin' });
        if (response.status === 429) {
          const header = response.headers.get('Retry-After')?.trim() ?? '';
          const now = Date.now();
          const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
          const delay = Number.isFinite(until) ? Math.max(1000, until - now) : 1000 * 2 ** retries;
          resumeAt = Math.max(resumeAt, now + delay);
          if (retries++ >= 3) throw new Error('Attachment still rate limited');
          waiting();
          enqueue();
          return;
        }
        if ([404, 410, 415].includes(response.status)) return resolve(null);
        if (!response.ok) throw new Error('Could not load attachment');
        resolve(await response.blob());
      }
      function start() {
        signal.removeEventListener('abort', cancel);
        void load().catch(reject).finally(() => {
          active--;
          drain();
        });
      }
      enqueue();
    });
  };
}

export const requestThumbnail = createThumbnailQueue();
