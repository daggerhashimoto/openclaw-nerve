import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { applyMention, filterMentionAgents, getMentionQuery, type MentionAgent, type MentionQuery } from '@/features/chat/box/mentions';

interface UseMentionMenuParams {
  /** Every agent the app knows, in the order of the agents list. */
  agents: readonly MentionAgent[];
  /** The text and the caret of the field as they are now. */
  read: () => { text: string; caret: number; caretEnd?: number };
  /** Puts the finished mention into the field, at the caret it names. */
  apply: (next: { text: string; caret: number }) => void;
}

/**
 * The @ mention menu of a plain textarea: the query under the caret, the agents that
 * answer to it, and the keys that choose between them. Selecting never sends; it only
 * rewrites the word the caret stands in, keeping what surrounds it.
 */
export function useMentionMenu({ agents, read, apply }: UseMentionMenuParams) {
  const id = useId();
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const queryRef = useRef<MentionQuery | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const selectedRef = useRef(0);
  const latest = useRef({ agents, read, apply });
  useEffect(() => {
    latest.current = { agents, read, apply };
  });

  const options = useMemo(() => filterMentionAgents(query?.query ?? '', agents), [query, agents]);
  const key = query ? `${query.start}:${query.query}` : null;
  const open = query !== null && options.length > 0 && key !== dismissed;

  /** Reads the field again: the menu follows the caret, and a query that left closes it. */
  const sync = useCallback((text: string, caret: number) => {
    const next = getMentionQuery(text, caret);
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
    const active = getMentionQuery(field.text, field.caret);
    setDismissed(active ? `${active.start}:${active.query}` : key);
    setSelected(0);
    selectedRef.current = 0;
  }, [key]);

  const pick = useCallback((index: number) => {
    const { read: readField, apply: put } = latest.current;
    const field = readField();
    const active = getMentionQuery(field.text, field.caret);
    if (!active) return;
    const choices = filterMentionAgents(active.query, latest.current.agents);
    const chosen = choices[((index % choices.length) + choices.length) % choices.length];
    if (!chosen) return;
    put(applyMention(field.text, active, chosen.id));
    queryRef.current = null;
    setQuery(null);
    setDismissed(`${active.start}:${chosen.id}`);
    setSelected(0);
    selectedRef.current = 0;
  }, []);

  /** The menu answers to click and keyboard alike; neither sends nor executes anything. */
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const field = latest.current.read();
    const active = getMentionQuery(field.text, field.caret);
    if (!active) return false;
    if (filterMentionAgents(active.query, latest.current.agents).length === 0) return false;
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
