/**
 * Call deep links: `/?call=<id>&action=answer|decline`.
 *
 * A push notification's click opens this URL. When a Nerve window is already
 * open, the service worker may instead post a message to it; both routes end
 * in the same handler. The push worker posts `PushActionMessage`
 * (`nerve:push-action`, see `src/push/contract.ts`); the older
 * `nerve:call-action` shape is still accepted.
 */

import { PUSH_ACTION_MESSAGE_TYPE } from '../../push/contract';
import type { CallDeepLink, CallDeepLinkAction } from './types';

const CALL_ID_RE = /^call_[A-Za-z0-9_-]{8,64}$/;
export const CALL_ACTION_MESSAGE_TYPE = 'nerve:call-action';

/** Acknowledge only answers accepted by a mounted calls handler. */
export function subscribeToAndroidAnswers(handler: (link: CallDeepLink) => void): () => void {
  const onAnswer = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== 'string' || !CALL_ID_RE.test(event.detail)) return;
    handler({ callId: event.detail, action: 'answer' });
    event.preventDefault();
  };
  window.addEventListener('nerve-android:answer', onAnswer);
  return () => window.removeEventListener('nerve-android:answer', onAnswer);
}

function toAction(value: unknown): CallDeepLinkAction | null {
  return value === 'answer' || value === 'decline' ? value : null;
}

/** Parse a call deep link from a URL search string. */
export function parseCallDeepLink(search: string): CallDeepLink | null {
  const params = new URLSearchParams(search);
  const callId = params.get('call');
  const action = toAction(params.get('action'));
  if (!callId || !CALL_ID_RE.test(callId) || !action) return null;
  return { callId, action };
}

/** Parse a service-worker message. */
export function parseCallActionMessage(data: unknown): CallDeepLink | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { type?: unknown; kind?: unknown; callId?: unknown; action?: unknown };
  const fromPush = record.type === PUSH_ACTION_MESSAGE_TYPE;
  if (record.type !== CALL_ACTION_MESSAGE_TYPE && !fromPush) return null;
  // A push action for a notice may share an action id; only a call can answer.
  if (fromPush && record.kind !== 'call') return null;
  // A body click posts `default`: open the app without answering. The caller's
  // `action` still has to be answer or decline for a link to be produced.
  const action = toAction(record.action);
  if (typeof record.callId !== 'string' || !CALL_ID_RE.test(record.callId) || !action) return null;
  return { callId: record.callId, action };
}

/**
 * Read and remove the call deep link from the current URL so a reload or a
 * shared link never answers twice. Other query parameters are kept.
 */
export function takeCallDeepLink(win: Window = window): CallDeepLink | null {
  const link = parseCallDeepLink(win.location.search);
  const params = new URLSearchParams(win.location.search);
  if (!params.has('call') && !params.has('action')) return link;
  params.delete('call');
  params.delete('action');
  const query = params.toString();
  const next = `${win.location.pathname}${query ? `?${query}` : ''}${win.location.hash}`;
  try {
    win.history.replaceState(win.history.state, '', next);
  } catch {
    // Some embedded browsers refuse replaceState; the action still runs once.
  }
  return link;
}

/** Listen for call actions posted by the service worker. Returns an unsubscribe. */
export function subscribeToCallActionMessages(
  handler: (link: CallDeepLink) => void,
  container: ServiceWorkerContainer | undefined = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
): () => void {
  if (!container?.addEventListener) return () => undefined;
  const onMessage = (event: MessageEvent) => {
    const link = parseCallActionMessage(event.data);
    if (link) handler(link);
  };
  container.addEventListener('message', onMessage);
  return () => container.removeEventListener('message', onMessage);
}
