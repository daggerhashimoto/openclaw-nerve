/**
 * Reactive module store indicating whether any realtime voice call is currently
 * active. Tracks ownership by token so a call finishing late cannot clear the
 * active state of a replacement call.
 */

type VoiceCallActiveListener = (active: boolean) => void;

const MANUAL_OWNER = Symbol('voice-call-manual');
const activeOwners = new Set<symbol>();
const listeners = new Set<VoiceCallActiveListener>();

function notify(wasActive: boolean): void {
  const nowActive = activeOwners.size > 0;
  if (wasActive === nowActive) return;
  for (const listener of listeners) {
    listener(nowActive);
  }
}

export function isVoiceCallActive(): boolean {
  return activeOwners.size > 0;
}

export function acquireVoiceCallActive(owner: symbol): void {
  const wasActive = activeOwners.size > 0;
  activeOwners.add(owner);
  notify(wasActive);
}

export function releaseVoiceCallActive(owner: symbol): void {
  const wasActive = activeOwners.size > 0;
  activeOwners.delete(owner);
  notify(wasActive);
}

export function setVoiceCallActive(active: boolean): void {
  if (active) {
    acquireVoiceCallActive(MANUAL_OWNER);
  } else {
    releaseVoiceCallActive(MANUAL_OWNER);
  }
}

export function subscribeVoiceCallActive(listener: VoiceCallActiveListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
