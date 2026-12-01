/**
 * App-side hook for notification clicks.
 *
 * The worker posts a `nerve:push-action` message to an open Nerve window; a
 * cold start instead carries `?call=<id>&action=answer|decline` in the URL.
 * This module is the generic receiver for both. The incoming-call UI has its
 * own call-specific receiver in `src/features/calls/deepLink.ts` (it accepts
 * this message shape); this seam stays available for other push actions.
 */

import {
  CALL_ACTION_QUERY_PARAM,
  CALL_QUERY_PARAM,
  isPushActionMessage,
  parseCallIntent,
  type CallIntent,
  type PushActionMessage,
} from './contract';

/**
 * Listen for notification-click messages from the worker. Returns the
 * unsubscribe function. A no-op where service workers do not exist.
 */
export function subscribeToPushActions(
  handler: (message: PushActionMessage) => void,
  target: Pick<ServiceWorkerContainer, 'addEventListener' | 'removeEventListener'> | undefined =
    typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
): () => void {
  if (!target) return () => {};

  const onMessage = (event: MessageEvent) => {
    if (isPushActionMessage(event.data)) handler(event.data);
  };
  target.addEventListener('message', onMessage as EventListener);
  return () => target.removeEventListener('message', onMessage as EventListener);
}

/** The call intent carried by the current URL, if any. */
export function readCallIntentFromLocation(location: Pick<Location, 'search'> = window.location): CallIntent | null {
  return parseCallIntent(location.search);
}

/**
 * Remove `call` / `action` from the address bar once the app has taken the
 * intent, so a reload or a shared URL does not answer the call twice.
 */
export function clearCallIntentFromLocation(
  win: Pick<Window, 'location' | 'history'> = window,
): void {
  const url = new URL(win.location.href);
  if (!url.searchParams.has(CALL_QUERY_PARAM) && !url.searchParams.has(CALL_ACTION_QUERY_PARAM)) return;
  url.searchParams.delete(CALL_QUERY_PARAM);
  url.searchParams.delete(CALL_ACTION_QUERY_PARAM);
  win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}
