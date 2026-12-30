import { afterEach, describe, expect, it, vi } from 'vitest';
import { createThumbnailQueue } from './thumbnailQueue';

function limited(value = '2') {
  return new Response(null, { status: 429, headers: { 'Retry-After': value } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('protected thumbnail queue', () => {
  it.each(['seconds', 'date'])('pauses other images for Retry-After (%s) and recovers', async kind => {
    vi.useFakeTimers({ now: 100000 });
    const fetcher = vi.fn().mockResolvedValueOnce(limited(kind === 'date' ? new Date(102000).toUTCString() : '2'))
      .mockImplementation(async () => new Response('png'));
    vi.stubGlobal('fetch', fetcher);
    const request = createThumbnailQueue();
    const { signal } = new AbortController();
    const waiting = vi.fn();
    const first = request('a', signal, waiting);
    await vi.advanceTimersByTimeAsync(0);
    const second = request('b', signal, waiting);
    await vi.advanceTimersByTimeAsync(1999);
    expect(waiting).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Promise.all([first, second])).map(b => b?.size)).toEqual([3, 3]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('limits concurrency and drops queued pictures on navigation', async () => {
    const release: Array<() => void> = [];
    const fetcher = vi.fn(() => new Promise<Response>(resolve => release.push(() => resolve(new Response('ok')))));
    vi.stubGlobal('fetch', fetcher);
    const request = createThumbnailQueue();
    const other = new AbortController();
    const running = ['a', 'b'].map(src => request(src, new AbortController().signal, vi.fn()));
    const queued = request('c', other.signal, vi.fn());
    expect(fetcher).toHaveBeenCalledTimes(2);
    other.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    release.forEach(done => done());
    await Promise.all(running);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('stops after three retries even with a bad header', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => limited('invalid'));
    vi.stubGlobal('fetch', fetcher);
    const result = expect(createThumbnailQueue()('a', new AbortController().signal, vi.fn())).rejects.toThrow('rate limited');
    await vi.runAllTimersAsync();
    await result;
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('does not retry an expired file or treat server errors as missing', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    const request = createThumbnailQueue();
    const { signal } = new AbortController();
    expect(await request('a', signal, vi.fn())).toBeNull();
    await expect(request('b', signal, vi.fn())).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
