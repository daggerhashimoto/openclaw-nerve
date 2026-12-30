/**
 * Is this page running inside the Nerve macOS app?
 *
 * The app appends `NerveDesktop/<version>` to its user agent
 * (integrations/desktop/main.cjs), so the page can tell the app from a desktop
 * browser. Pure so tests can pass a user agent; the default reads the live one.
 */
export function isNerveDesktopApp(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return userAgent.includes('NerveDesktop/');
}
