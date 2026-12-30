import { describe, expect, it } from 'vitest';
import { isNerveDesktopApp } from './nerveDesktop';

const ELECTRON =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Nerve/1.0.1 Chrome/150.0.0.0 Electron/45.8.2 Safari/537.36';

describe('isNerveDesktopApp', () => {
  it('recognises the app by the marker it adds to the user agent', () => {
    expect(isNerveDesktopApp(`${ELECTRON} NerveDesktop/1.0.1`)).toBe(true);
  });

  it('is false in other Electron shells, desktop browsers and the Android app', () => {
    expect(isNerveDesktopApp(ELECTRON)).toBe(false);
    expect(isNerveDesktopApp('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605.1.15')).toBe(false);
    expect(isNerveDesktopApp('Mozilla/5.0 (Linux; Android 15) Chrome/140.0 NerveAndroid/0.1.2')).toBe(false);
  });

  it('reads the live user agent by default', () => {
    expect(isNerveDesktopApp()).toBe(false);
  });
});
