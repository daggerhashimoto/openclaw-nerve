/**
 * Is this page running inside the Nerve Android app?
 *
 * The app's WebView appends `NerveAndroid/<version>` to its user agent
 * (MainActivity.kt), so the page can tell the app from Chrome on Android. Pure
 * so tests can pass a user agent; the default reads the live one.
 */
export function isNerveAndroidApp(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return userAgent.includes('NerveAndroid/');
}
