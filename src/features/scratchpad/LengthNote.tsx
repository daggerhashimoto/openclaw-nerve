import { NOTE_TEXT_MAX } from './types';

/** The character count, shown only when a note is near or over the limit. */
export function LengthNote({ length }: { length: number }) {
  if (length < NOTE_TEXT_MAX * 0.9) return null;
  const over = length > NOTE_TEXT_MAX;
  return (
    <p role={over ? 'alert' : undefined} className={`type-small shrink-0 px-(--note-side) pb-[0.2667rem] ${over ? 'text-red-text' : ''}`}>
      {length.toLocaleString('en')} of {NOTE_TEXT_MAX.toLocaleString('en')} characters.{over && ' Shorten the note to save it.'}
    </p>
  );
}
