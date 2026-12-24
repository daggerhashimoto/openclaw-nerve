import { piecesOf } from './noteText';

/** Words with the searched ones marked. */
export function Marked({ text, words }: { text: string; words: readonly string[] }) {
  if (words.length === 0) return <span>{text}</span>;
  return piecesOf(text, words).map((piece, i) => (piece.marked ? <mark key={i}>{piece.text}</mark> : <span key={i}>{piece.text}</span>));
}
