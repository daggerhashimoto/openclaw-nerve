import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { isComposing } from '@/lib/isComposing';

interface HeldDraft {
  draft: string;
  setDraft: (text: string) => void;
  /** The draft as it is now, for a send that is answered after this field is gone. */
  read?: () => string;
}

/**
 * A draft that goes out with Enter and takes a new line with Shift Enter, as the message box does. The
 * words go once the gateway has them: a send it turns down keeps them, and so does a draft that was changed
 * while its send was out. `held` keeps the draft with the caller.
 */
export function useSendField(send: (text: string) => false | Promise<boolean>, held?: HeldDraft, onAccepted?: () => void) {
  const [own, setOwn] = useState('');
  const draft = held ? held.draft : own;
  const setDraft = held ? held.setDraft : setOwn;
  const input = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(draft);
  useLayoutEffect(() => { latest.current = draft; }, [draft]);

  const submit = () => {
    const text = draft;
    const sending = send(text);
    if (!sending) return;
    void sending.then((accepted) => {
      const now = held?.read ? held.read() : latest.current;
      if (!accepted || now !== text) return;
      setDraft('');
      onAccepted?.();
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // The keys of a composition belong to the input method; acting on them sends half a word
    if (isComposing(event)) return;
    if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  };

  return { draft, setDraft, input, submit, onKeyDown };
}
