/**
 * Reactive module store indicating whether a realtime voice call is currently
 * active. Allows dictation / wake-word hooks to suspend microphone and
 * SpeechRecognition usage without wiring props through App.tsx.
 */

type VoiceCallActiveListener = (active: boolean) => void;

let voiceCallActive = false;
const listeners = new Set<VoiceCallActiveListener>();

export function isVoiceCallActive(): boolean {
  return voiceCallActive;
}

export function setVoiceCallActive(active: boolean): void {
  if (voiceCallActive === active) return;
  voiceCallActive = active;
  for (const listener of listeners) {
    listener(voiceCallActive);
  }
}

export function subscribeVoiceCallActive(listener: VoiceCallActiveListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
