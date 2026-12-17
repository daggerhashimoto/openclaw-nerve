/**
 * Who has the microphone and the Shift voice keys.
 *
 * The chat composer keeps its voice input running for the wake word, so a second voice input on
 * the page (the note box) has to take turns with it. One recording at a time holds the
 * microphone. A voice input on top of the page takes the Shift keys while it is open, so double
 * Shift does not start a chat message behind it.
 */

type MicrophoneListener = (changedBy: symbol) => void;

let holder: symbol | null = null;
let keyOwner: symbol | null = null;
const listeners = new Set<MicrophoneListener>();

/** Take the microphone for a recording. False while another voice input is recording. */
export function claimMicrophone(owner: symbol): boolean {
  if (holder && holder !== owner) return false;
  if (!holder) {
    holder = owner;
    for (const listener of listeners) listener(owner);
  }
  return true;
}

export function releaseMicrophone(owner: symbol): void {
  if (holder !== owner) return;
  holder = null;
  for (const listener of listeners) listener(owner);
}

export function microphoneHeldByOther(owner: symbol): boolean {
  return holder !== null && holder !== owner;
}

export function subscribeMicrophone(listener: MicrophoneListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Take the Shift voice keys until the returned function is called. */
export function claimVoiceKeys(owner: symbol): () => void {
  keyOwner = owner;
  return () => { if (keyOwner === owner) keyOwner = null; };
}

/** Whether the Shift voice keys are for `owner`: the one recording, else the one on top, else anyone. */
export function hasVoiceKeys(owner: symbol): boolean {
  return (holder ?? keyOwner ?? owner) === owner;
}
