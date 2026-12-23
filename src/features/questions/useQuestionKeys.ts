import { useEffect, useRef, type RefObject } from 'react';
import { isFresh } from '@/lib/freshPress';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { numberKeyOf } from '@/lib/numberKeys';
import type { QuestionControl } from './useQuestionControl';

/** Marks the element that holds a question, so that the keys pressed in one never answer another. */
export const QUESTION_ATTRIBUTE = 'data-question';

interface QuestionKeys {
  /** The keys work wherever the focus is on the page, as long as it is in no other question. */
  everywhere?: boolean;
  enabled?: boolean;
  /** After the last option, one more number leads to the own answer. */
  onOwn?: () => void;
}

/**
 * The keys of a question: 1 to 9 pick an option unless somebody is typing. Enter goes on from a picked
 * option, a private answer or the question itself, and Ctrl or Command with Enter from anywhere in it.
 */
export function useQuestionKeys(root: RefObject<HTMLElement | null>, control: QuestionControl | null, { everywhere = false, enabled = true, onOwn }: QuestionKeys = {}): void {
  const latest = useRef({ control, onOwn });
  useEffect(() => { latest.current = { control, onOwn }; });
  const active = enabled && control !== null;

  useEffect(() => {
    if (!active) return;
    function press(event: KeyboardEvent) {
      const { control: current, onOwn: toOwn } = latest.current;
      const target = event.target instanceof Element ? event.target : null;
      const inside = Boolean(target && root.current?.contains(target));
      if (!current || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!inside && (!everywhere || target?.closest(`[${QUESTION_ATTRIBUTE}]`) || isModalDialogOpen())) return;

      const number = numberKeyOf(event);
      if (number !== null) {
        const options = current.question.options.length;
        if (number > options + (toOwn ? 1 : 0)) return;
        event.preventDefault();
        if (number > options) toOwn?.();
        else if (!isFresh(root.current)) current.pick(number, true);
        return;
      }
      if (event.key !== 'Enter' || !inside || event.shiftKey || event.altKey) return;
      const held = event.metaKey || event.ctrlKey;
      // A private answer is one line, so Enter has nothing else to do in it
      const done = target?.matches('[role="radio"][aria-checked="true"], input[type="password"]');
      if (!held && !done && target !== root.current) return;
      event.preventDefault();
      // The question that came up after the last Enter, or while somebody was pressing one
      if (!isFresh(root.current)) current.next();
    }
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [active, everywhere, root]);
}
