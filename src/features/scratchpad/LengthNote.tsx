import { NOTE_TEXT_MAX } from './types';

/** The character count, shown only when a note is near or over the limit. */
export function LengthNote({ length }: { length: number }) {
  if (length < NOTE_TEXT_MAX * 0.9) return null;
  const over = length > NOTE_TEXT_MAX;
  return (
    <p role={over ? 'alert' : undefined} className={`shrink-0 px-3 pb-1 text-[0.8rem] ${over ? 'text-destructive' : 'text-muted-foreground'}`}>
      <span className="font-mono tabular">{length.toLocaleString('en')}</span> of{' '}
      <span className="font-mono tabular">{NOTE_TEXT_MAX.toLocaleString('en')}</span> characters
      {over && '. Shorten the note to save it.'}
    </p>
  );
}
