import { describe, expect, it } from 'vitest';
import { isNerveAndroidApp } from './nerveAndroid';

describe('isNerveAndroidApp', () => {
  it('recognises the app by the token its WebView adds to the user agent', () => {
    expect(
      isNerveAndroidApp(
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 NerveAndroid/0.1.2',
      ),
    ).toBe(true);
  });

  it('is false in Chrome on Android, the installed PWA, and desktop browsers', () => {
    expect(
      isNerveAndroidApp(
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36',
      ),
    ).toBe(false);
    expect(isNerveAndroidApp('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605.1.15')).toBe(false);
  });

  it('reads the live user agent by default', () => {
    expect(isNerveAndroidApp()).toBe(false);
  });
});
