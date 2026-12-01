/**
 * Browser connectivity for the installed app. `navigator.onLine` is the browser's
 * view (a Wi-Fi network with no route still reports online), so this only ever adds
 * an offline warning; the gateway's own reconnecting banner covers the rest.
 */

export interface OnlineStatusNavigator {
  readonly onLine: boolean;
}

export interface OnlineStatusWindow {
  addEventListener(type: 'online' | 'offline', listener: () => void): void;
  removeEventListener(type: 'online' | 'offline', listener: () => void): void;
}

export function readOnlineStatus(
  nav: OnlineStatusNavigator | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): boolean {
  return nav?.onLine !== false;
}

/** Call `listener` on every online/offline change. Returns an unsubscribe. */
export function subscribeToOnlineStatus(
  listener: (online: boolean) => void,
  win: OnlineStatusWindow = window,
  nav: OnlineStatusNavigator | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): () => void {
  const update = () => listener(readOnlineStatus(nav));
  win.addEventListener('online', update);
  win.addEventListener('offline', update);
  return () => {
    win.removeEventListener('online', update);
    win.removeEventListener('offline', update);
  };
}
