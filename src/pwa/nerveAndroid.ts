/**
 * Is this page running inside a Nerve native app?
 *
 * Both apps append a token to the user agent: `NerveAndroid/<version>` in the
 * Android WebView and `NerveiOS/<version>` in the iOS WKWebView. The page uses
 * the token to replace browser-only features (web push, service worker) with
 * the native ones, and to ask the native bridge whether calls ring natively.
 * Pure so tests can pass a user agent; the default reads the live one.
 */
export function isNerveAndroidApp(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return userAgent.includes('NerveAndroid/');
}

export function isNerveIosApp(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return userAgent.includes('NerveiOS/');
}

/** Android or iOS app, as opposed to Chrome, Safari or the installed PWA. */
export function isNerveNativeApp(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return isNerveAndroidApp(userAgent) || isNerveIosApp(userAgent);
}
