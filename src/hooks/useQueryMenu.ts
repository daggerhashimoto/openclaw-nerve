import { useCallback, useLayoutEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

export interface QueryMenuQuery {
  query: string;
  start: number;
}

/**
 * The pure rules of one sigil menu: what opens it, what it lists, and what a
 * choice writes. The mention menu and the skill menu are the same machine over
 * different rules.
 */
export interface QueryMenuKernel<T> {
  /** The query under the caret, or null where the sigil opens nothing. */
  getQuery: (text: string, caret: number) => QueryMenuQuery | null;
  /** The choices that answer to a query, in the order of the list. */
  filter: (query: string) => readonly T[];
  /** Rewrites the field with the choice written over the query. */
  apply: (text: string, query: QueryMenuQuery, choice: T) => { text: string; caret: number };
  /** The stable word of a choice, for the key that remembers a dismissal. */
  label: (choice: T) => string;
}

interface UseQueryMenuParams<T> {
  kernel: QueryMenuKernel<T>;
  /** The text and the caret of the field as they are now. */
  read: () => { text: string; caret: number; caretEnd?: number };
  /** Puts the finished choice into the field, at the caret it names. */
  apply: (next: { text: string; caret: number }) => void;
}

/**
 * A sigil menu of a plain textarea: the query under the caret, the choices that
 * answer to it, and the keys that choose between them. Selecting never sends;
 * it only rewrites the word the caret stands in, keeping what surrounds it.
 */
export function useQueryMenu<T>({ kernel, read, apply }: UseQueryMenuParams<T>) {
  const id = useId();
  const [query, setQuery] = useState<QueryMenuQuery | null>(null);
  const queryRef = useRef<QueryMenuQuery | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const selectedRef = useRef(0);
  const latest = useRef({ kernel, read, apply });

  const options = useMemo(() => kernel.filter(query?.query ?? ''), [query, kernel]);
  const lastIndex = Math.max(0, options.length - 1);
  if (selected > lastIndex) setSelected(lastIndex);
  useLayoutEffect(() => {
    latest.current = { kernel, read, apply };
    selectedRef.current = selected;
  });
  const key = query ? `${query.start}:${query.query}` : null;
  const open = query !== null && options.length > 0 && key !== dismissed;

  /** Reads the field again: the menu follows the caret, and a query that left closes it. */
  const sync = useCallback((text: string, caret: number) => {
    const next = latest.current.kernel.getQuery(text, caret);
    if (queryRef.current?.start === next?.start && queryRef.current?.query === next?.query) return;
    queryRef.current = next;
    setQuery(next);
    if (!next) setDismissed(null);
    setSelected(0);
    selectedRef.current = 0;
  }, []);

  /** Puts the menu away for this query; typing a new one brings it back. */
  const dismiss = useCallback(() => {
    const field = latest.current.read();
    const active = latest.current.kernel.getQuery(field.text, field.caret);
    setDismissed(active ? `${active.start}:${active.query}` : key);
    setSelected(0);
    selectedRef.current = 0;
  }, [key]);

  const pick = useCallback((index: number) => {
    const { read: readField, apply: put, kernel } = latest.current;
    const field = readField();
    const active = kernel.getQuery(field.text, field.caret);
    if (!active) return;
    const choices = kernel.filter(active.query);
    const chosen = choices[((index % choices.length) + choices.length) % choices.length];
    if (!chosen) return;
    put(kernel.apply(field.text, active, chosen));
    queryRef.current = null;
    setQuery(null);
    setDismissed(`${active.start}:${kernel.label(chosen)}`);
    setSelected(0);
    selectedRef.current = 0;
  }, []);

  /** The menu answers to click and keyboard alike; neither sends nor executes anything. */
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const field = latest.current.read();
    const active = latest.current.kernel.getQuery(field.text, field.caret);
    if (!active) return false;
    if (latest.current.kernel.filter(active.query).length === 0) return false;
    // Escape puts the menu away for this query, selection or not
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(`${active.start}:${active.query}`);
      setSelected(0);
      selectedRef.current = 0;
      return true;
    }
    // A selection answers Tab the way it always did: the menu only completes at a lone caret
    if (field.caretEnd !== undefined && field.caretEnd !== field.caret) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = (selectedRef.current + 1) % Math.max(options.length, 1);
      selectedRef.current = next;
      setSelected(next);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const count = Math.max(options.length, 1);
      const next = (selectedRef.current - 1 + count) % count;
      selectedRef.current = next;
      setSelected(next);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
      event.preventDefault();
      pick(selectedRef.current);
      return true;
    }
    return false;
  }, [options.length, pick]);

  const reset = useCallback(() => {
    queryRef.current = null;
    setQuery(null);
    setDismissed(null);
    setSelected(0);
    selectedRef.current = 0;
  }, []);

  return { id, options, open, selected, sync, dismiss, pick, handleKeyDown, reset };
}
