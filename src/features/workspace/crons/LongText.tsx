import { useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';

/** Up to this many letters a task is a sentence or two, and stands in the heading face. */
const SAID = 280;
/** Beyond this many lines or letters the rest folds away. */
const MOST_LINES = 14;
const MOST_LETTERS = 1200;

/** A task as it was written. A long one is set for reading, and shows its start until all of it is asked for. */
export function LongText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const words = text.trim();
  const long = words.length > MOST_LETTERS || words.split('\n').length > MOST_LINES;
  if (words.length <= SAID) return <p className="cron-said whitespace-pre-line">{words}</p>;
  return (
    <>
      <p className={cn('type-reading whitespace-pre-line text-heading [overflow-wrap:anywhere]', long && !whole && 'line-clamp-[12]')}>{words}</p>
      {long && <p className="type-small mt-[0.3333rem]"><WordButton aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? 'Show less' : 'Show all of it'}</WordButton></p>}
    </>
  );
}
