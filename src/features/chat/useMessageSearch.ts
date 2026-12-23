/**
 * useMessageSearch: Filter and navigate through chat messages
 * 
 * Usage:
 *   const search = useMessageSearch(messages);
 *   
 *   // In render:
 *   {search.isActive && <SearchBar {...search} />}
 *   
 *   // What the transcript marks and opens:
 *   <TurnList search={{ query: search.settledQuery, at: search.currentMatch?.message ?? null, visit }} ... />
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { agentMessageText } from './agentMessages';
import { shownText } from './transcript/rows';
import type { ChatMsg } from './types';

export interface MessageMatch {
  messageIndex: number;
  message: ChatMsg;
}

export interface UseMessageSearchReturn {
  // State
  query: string;
  /** The query once typing has paused: what the rows mark, so a key does not draw every row that holds it. */
  settledQuery: string;
  isActive: boolean;
  
  // Results
  matches: MessageMatch[];
  matchCount: number;
  currentMatchIndex: number;
  currentMatch: MessageMatch | null;
  
  // Actions
  setQuery: (q: string, target?: ChatMsg) => void;
  nextMatch: () => void;
  prevMatch: () => void;
  goToMatch: (index: number) => void;
  open: () => void;
  close: () => void;
  clear: () => void;
}

/**
 * The text a search looks in: the words of the message as the transcript shows them, and the
 * results a tool row holds (its own, or its group entries'). A result is kept apart from
 * rawText, which stays the call for copy, diffs and file previews.
 */
function searchableTexts(msg: ChatMsg): string[] {
  if (msg.agentMessage) {
    const { summary = '', reply = '', problem } = msg.agentMessage;
    return [agentMessageText(msg), summary, reply, problem?.reason ?? ''];
  }
  const texts = [shownText(msg)];
  if (msg.toolResult !== undefined) texts.push(msg.toolResult);
  for (const entry of msg.toolGroup ?? []) {
    if (entry.result !== undefined) texts.push(entry.result);
  }
  return texts;
}

/** Whether a message holds the query, ignoring case. */
export function holdsQuery(msg: ChatMsg, query: string): boolean {
  if (!query.trim()) return false;
  const q = query.toLowerCase();
  return searchableTexts(msg).some((text) => text.toLowerCase().includes(q));
}

/** The messages that hold the query, oldest first. */
function findMatches(messages: ChatMsg[], query: string): MessageMatch[] {
  const results: MessageMatch[] = [];
  messages.forEach((msg, index) => {
    if (holdsQuery(msg, query)) results.push({ messageIndex: index, message: msg });
  });
  return results;
}

/** How long typing waits before the rows mark the query. */
const SETTLE_MS = 150;

/** Whether two rows are the same message (a row read again is a new object with the same id). */
function sameMessage(a: ChatMsg, b: ChatMsg): boolean {
  return a === b || Boolean(a.msgId && a.msgId === b.msgId) || Boolean(a.tempId && a.tempId === b.tempId);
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
  // The query the rows mark: it follows `query` once typing pauses, and drops at once when the query empties
  const [settledQuery, setSettledQuery] = useState('');
  useEffect(() => {
    if (!query.trim()) return;
    const timer = setTimeout(() => setSettledQuery(query), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  // The current match: its place among the matches, and its message, so rows coming in
  // (an older page with matches of its own) do not move the search off it
  const [current, setCurrent] = useState<{ index: number; message: ChatMsg | null }>({ index: 0, message: null });

  // Find all matching messages
  const matches = useMemo<MessageMatch[]>(() => findMatches(messages, query), [messages, query]);

  const matchCount = matches.length;

  // Derive a safe index without useEffect: avoids setState-in-effect for bounds checking.
  // The current message wherever it now is; once it is gone, its old place kept within bounds.
  const held = current.message ? matches.findIndex((match) => sameMessage(match.message, current.message!)) : -1;
  const safeMatchIndex = matchCount > 0 ? (held >= 0 ? held : Math.min(current.index, matchCount - 1)) : 0;
  // That fallback becomes the current message (matches that arrived for a query with none, or
  // the message gone), so the next rows to come in do not move the search off it either
  if (matchCount > 0 && held < 0) setCurrent({ index: safeMatchIndex, message: matches[safeMatchIndex].message });

  // Current match (null if no matches)
  const currentMatch = matchCount > 0 ? matches[safeMatchIndex] : null;

  const setQuery = useCallback((q: string, target?: ChatMsg) => {
    setQueryState(q);
    if (!q.trim()) setSettledQuery('');
    const found = findMatches(messages, q);
    const onScreen = found.findIndex((match) => match.messageIndex >= firstShown);
    const requested = target ? found.findIndex(match => sameMessage(match.message, target)) : -1;
    const index = requested >= 0 ? requested : onScreen >= 0 ? onScreen : Math.max(0, found.length - 1);
    setCurrent({ index, message: found[index]?.message ?? null });
  }, [messages, firstShown]);

  const goToMatch = useCallback((index: number) => {
    if (index >= 0 && index < matchCount) {
      setCurrent({ index, message: matches[index].message });
    }
  }, [matches, matchCount]);

  const nextMatch = useCallback(() => {
    if (matchCount === 0) return;
    goToMatch((safeMatchIndex + 1) % matchCount);
  }, [goToMatch, safeMatchIndex, matchCount]);

  const prevMatch = useCallback(() => {
    if (matchCount === 0) return;
    goToMatch((safeMatchIndex - 1 + matchCount) % matchCount);
  }, [goToMatch, safeMatchIndex, matchCount]);

  const open = useCallback(() => {
    setIsActive(true);
  }, []);

  const close = useCallback(() => {
    setIsActive(false);
    setQueryState('');
    setSettledQuery('');
    setCurrent({ index: 0, message: null });
  }, []);

  const clear = useCallback(() => {
    setQueryState('');
    setSettledQuery('');
    setCurrent({ index: 0, message: null });
  }, []);

  return {
    query,
    settledQuery,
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
