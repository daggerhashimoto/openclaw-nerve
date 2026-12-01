/**
 * useMessageSearch: Filter and navigate through chat messages
 * 
 * Usage:
 *   const search = useMessageSearch(messages);
 *   
 *   // In render:
 *   {search.isActive && <SearchBar {...search} />}
 *   
 *   // Pass to MessageBubble:
 *   <MessageBubble searchQuery={search.query} ... />
 */

import { useState, useMemo, useCallback } from 'react';
import type { ChatMsg } from './types';

export interface MessageMatch {
  messageIndex: number;
  message: ChatMsg;
}

export interface UseMessageSearchReturn {
  // State
  query: string;
  isActive: boolean;
  
  // Results
  matches: MessageMatch[];
  matchCount: number;
  currentMatchIndex: number;
  currentMatch: MessageMatch | null;
  
  // Actions
  setQuery: (q: string) => void;
  nextMatch: () => void;
  prevMatch: () => void;
  goToMatch: (index: number) => void;
  open: () => void;
  close: () => void;
  clear: () => void;
}

/**
 * The text a search looks in: the message text, and the results a tool row
 * holds (its own, or its group entries'). A result is kept apart from rawText,
 * which stays the call for copy, diffs and file previews.
 */
function searchableTexts(msg: ChatMsg): string[] {
  const texts = [msg.rawText];
  if (msg.toolResult !== undefined) texts.push(msg.toolResult);
  for (const entry of msg.toolGroup ?? []) {
    if (entry.result !== undefined) texts.push(entry.result);
  }
  return texts;
}

/** The messages that hold the query, oldest first. */
function findMatches(messages: ChatMsg[], query: string): MessageMatch[] {
  if (!query.trim()) return [];
  const q = query.toLowerCase();
  const results: MessageMatch[] = [];
  messages.forEach((msg, index) => {
    if (searchableTexts(msg).some((text) => text.toLowerCase().includes(q))) {
      results.push({ messageIndex: index, message: msg });
    }
  });
  return results;
}

/**
 * Hook providing full-text search across chat messages with match navigation.
 * `messages` can hold rows above the ones on screen, which start at `firstShown`:
 * a new query starts on its first match on screen, and on the newest match above
 * the screen when none is on it.
 */
export function useMessageSearch(messages: ChatMsg[], firstShown = 0): UseMessageSearchReturn {
  const [query, setQueryState] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);

  // Find all matching messages
  const matches = useMemo<MessageMatch[]>(() => findMatches(messages, query), [messages, query]);

  const matchCount = matches.length;

  // Derive a safe index without useEffect: avoids setState-in-effect for bounds checking.
  // The raw state may temporarily exceed matchCount after matches shrink,
  // but safeMatchIndex always stays within bounds for display and navigation.
  const safeMatchIndex = matchCount > 0 ? Math.min(currentMatchIndex, matchCount - 1) : 0;

  // Current match (null if no matches)
  const currentMatch = matchCount > 0 ? matches[safeMatchIndex] : null;

  const setQuery = useCallback((q: string) => {
    setQueryState(q);
    const found = findMatches(messages, q);
    const onScreen = found.findIndex((match) => match.messageIndex >= firstShown);
    setCurrentMatchIndex(onScreen >= 0 ? onScreen : Math.max(0, found.length - 1));
  }, [messages, firstShown]);

  const nextMatch = useCallback(() => {
    if (matchCount === 0) return;
    setCurrentMatchIndex(prev => (prev + 1) % matchCount);
  }, [matchCount]);

  const prevMatch = useCallback(() => {
    if (matchCount === 0) return;
    setCurrentMatchIndex(prev => (prev - 1 + matchCount) % matchCount);
  }, [matchCount]);

  const goToMatch = useCallback((index: number) => {
    if (index >= 0 && index < matchCount) {
      setCurrentMatchIndex(index);
    }
  }, [matchCount]);

  const open = useCallback(() => {
    setIsActive(true);
  }, []);

  const close = useCallback(() => {
    setIsActive(false);
    setQueryState('');
    setCurrentMatchIndex(0);
  }, []);

  const clear = useCallback(() => {
    setQueryState('');
    setCurrentMatchIndex(0);
  }, []);

  return {
    query,
    isActive,
    matches,
    matchCount,
    currentMatchIndex: safeMatchIndex,
    currentMatch,
    setQuery,
    nextMatch,
    prevMatch,
    goToMatch,
    open,
    close,
    clear,
  };
}
