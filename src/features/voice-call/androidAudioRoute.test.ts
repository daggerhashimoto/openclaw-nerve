/** The page's boot message to the Nerve Android app. */
import { describe, expect, it, vi } from 'vitest';
import { declareAndroidCallLifecycle } from './androidAudioRoute';

describe('declareAndroidCallLifecycle', () => {
  it('tells the Android app, with no call up, that this page reports its calls', () => {
    const postMessage = vi.fn();
    const win = { NerveAndroid: { postMessage } } as unknown as Window;
    declareAndroidCallLifecycle(win);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'call-active', active: false }));
  });

  it('sends nothing in a browser', () => {
    expect(() => declareAndroidCallLifecycle({} as Window)).not.toThrow();
  });
});
