/**
 * Calls inside a Nerve native app: when a call is up, and earpiece or
 * loudspeaker.
 *
 * The Android app injects `window.NerveAndroid` (an androidx.webkit message
 * listener that only accepts messages from the Nerve origin); the iOS app
 * exposes the same bridge through WKScriptMessageHandler. The call screen posts
 * `{ type: 'call-active', active }`: on true the app starts its in-call
 * service (microphone in the background, Hang up in the notification) and
 * puts the call on the earpiece, or on a connected headset; on false it ends
 * both. Granting the microphone alone (dictation) starts nothing. The page
 * asks for the loudspeaker with `{ type: 'audio-route', speaker }` and learns
 * the current route from the `nerve-android:audio-route` event the app
 * dispatches. Hang up in the app's notification dispatches
 * `nerve-android:hangup`, and the call ends itself. Mute in the iOS system
 * call screen (CallKit) dispatches a cancelable `nerve-android:set-muted` with
 * `{ muted }`; the call applies it and calls `preventDefault()`, which tells
 * the app the mute took effect. The other way round, the page's own Mute
 * button posts `{ type: 'call-muted', muted }` so the iOS app can show the same
 * state in CallKit; a mute that came from CallKit is not posted back. The
 * Android app ignores `call-muted`. In a browser the bridge is absent and
 * nothing here renders or sends.
 */

import { useCallback, useEffect, useState } from 'react';

export const AUDIO_ROUTE_EVENT = 'nerve-android:audio-route';
export const HANGUP_EVENT = 'nerve-android:hangup';
export const SET_MUTED_EVENT = 'nerve-android:set-muted';

export interface AndroidAudioBridge {
  postMessage(message: string): void;
}

/** The app's message channel, or null outside the Android app. */
export function getAndroidAudioBridge(win: Window = window): AndroidAudioBridge | null {
  const bridge = (win as unknown as { NerveAndroid?: Partial<AndroidAudioBridge> }).NerveAndroid;
  return bridge && typeof bridge.postMessage === 'function' ? (bridge as AndroidAudioBridge) : null;
}

function postCallActive(bridge: AndroidAudioBridge, active: boolean): void {
  bridge.postMessage(JSON.stringify({ type: 'call-active', active }));
}

/**
 * Tell the app that the page's own Mute button muted or unmuted the call, so
 * the iOS system call screen shows the same state. Only for mutes made on the
 * page: one that came from CallKit (`nerve-android:set-muted`) must not be
 * posted back. Does nothing outside the apps.
 */
export function postCallMuted(muted: boolean, win: Window = window): void {
  getAndroidAudioBridge(win)?.postMessage(JSON.stringify({ type: 'call-muted', muted }));
}

/**
 * Tell the app, once per page load, that this page reports its calls with
 * `call-active`. An older page never does, so the app then keeps treating a
 * microphone grant as a call. Runs at boot because dictation can grant the
 * microphone before the call screen ever loads.
 */
export function declareAndroidCallLifecycle(win: Window = window): void {
  const bridge = getAndroidAudioBridge(win);
  if (bridge) postCallActive(bridge, false);
}

/** Report to the app whether a call holds the microphone, and that it ended on unmount. */
export function useAndroidCallActive(active: boolean, win: Window = window): void {
  const [bridge] = useState(() => getAndroidAudioBridge(win));
  useEffect(() => {
    if (!bridge || !active) return;
    postCallActive(bridge, true);
    return () => postCallActive(bridge, false);
  }, [bridge, active]);
}

export interface AndroidAudioRoute {
  /** True inside the Android app, where the speaker control applies. */
  available: boolean;
  /** True while the call plays on the loudspeaker. */
  speaker: boolean;
  setSpeaker(on: boolean): void;
}

/**
 * Follow the app's audio route while `active` (a call is up) and switch it.
 * Asks the app for the current route whenever the call becomes active, so a
 * page that reloads mid-call shows the right state.
 */
export function useAndroidAudioRoute(active: boolean, win: Window = window): AndroidAudioRoute {
  const [bridge] = useState(() => getAndroidAudioBridge(win));
  const [speaker, setSpeakerState] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    const onRoute = (event: Event) => {
      const detail = (event as CustomEvent<{ speaker?: unknown }>).detail;
      if (typeof detail?.speaker === 'boolean') setSpeakerState(detail.speaker);
    };
    win.addEventListener(AUDIO_ROUTE_EVENT, onRoute);
    if (active) bridge.postMessage(JSON.stringify({ type: 'audio-route-query' }));
    return () => win.removeEventListener(AUDIO_ROUTE_EVENT, onRoute);
  }, [bridge, active, win]);

  const setSpeaker = useCallback((on: boolean) => {
    if (!bridge) return;
    setSpeakerState(on);
    bridge.postMessage(JSON.stringify({ type: 'audio-route', speaker: on }));
  }, [bridge]);

  return { available: bridge !== null, speaker, setSpeaker };
}
