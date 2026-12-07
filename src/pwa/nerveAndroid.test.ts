import { describe, expect, it } from 'vitest';
import { isNerveAndroidApp, isNerveIosApp, isNerveNativeApp } from './nerveAndroid';

const IOS_APP =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 NerveiOS/0.1.0';
const ANDROID_APP =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 NerveAndroid/0.1.2';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';

describe('native app user agents', () => {
  it('recognises the Android token its WebView adds', () => {
    expect(isNerveAndroidApp(ANDROID_APP)).toBe(true);
    expect(isNerveIosApp(ANDROID_APP)).toBe(false);
    expect(isNerveNativeApp(ANDROID_APP)).toBe(true);
  });

  it('recognises the iOS token its WKWebView adds', () => {
    expect(isNerveIosApp(IOS_APP)).toBe(true);
    expect(isNerveAndroidApp(IOS_APP)).toBe(false);
    expect(isNerveNativeApp(IOS_APP)).toBe(true);
  });

  it('is false in Chrome on Android, Safari on iOS, the installed PWA, and desktop browsers', () => {
    expect(
      isNerveNativeApp(
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36',
      ),
    ).toBe(false);
    expect(isNerveNativeApp(SAFARI)).toBe(false);
    expect(isNerveNativeApp('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605.1.15')).toBe(false);
  });

  it('reads the live user agent by default', () => {
    expect(isNerveNativeApp()).toBe(false);
  });
});
