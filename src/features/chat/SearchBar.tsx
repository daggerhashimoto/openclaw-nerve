/**
 * SearchBar: inline search input for filtering chat messages.
 *
 * Sits below the session header when search is active.
 * Keyboard shortcuts: Enter (next), Shift+Enter (prev), Escape (close)
 */

import { useRef, useEffect } from 'react';
import { Search, X, ChevronUp, ChevronDown } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';

interface SearchBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  matchCount: number;
  currentMatchIndex: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  /** Older messages are still on the gateway, not loaded: a search has not looked in them */
  olderUnsearched?: boolean;
  /** Older pages are being read for the query */
  searchingOlder?: boolean;
  /** Read older pages until the query is found or the conversation's start is reached */
  onSearchOlder?: () => void;
}

/** Inline search bar for filtering chat messages with match navigation. */
export function SearchBar({
  query,
  onQueryChange,
  matchCount,
  currentMatchIndex,
  onNext,
  onPrev,
  onClose,
  olderUnsearched = false,
  searchingOlder = false,
  onSearchOlder,
}: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  // Auto-focus on mount
  useEffect(() => {
    const timer = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 50);
    return () => clearTimeout(timer);
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  const hasResults = matchCount > 0;
  // Nothing found, and nothing older left to look in
  const noResults = query.trim() && matchCount === 0 && !olderUnsearched && !searchingOlder;

  return (
    <div role="search" data-column-head className="chat-search">
      <Input
        ref={inputRef}
        size={32}
        icon={Search}
        className="min-w-0 flex-1"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Search messages"
        aria-label="Search messages"
        spellCheck={false}
        end={query.trim() ? (
          <span role="status" className={cn('chat-search-count', noResults && 'text-red-text')}>
            {hasResults ? (
              <>{currentMatchIndex + 1} / {matchCount}{olderUnsearched && <span className="chat-search-where"> in loaded messages</span>}</>
            ) : searchingOlder ? (
              <>Searching<span className="chat-search-where"> older messages</span></>
            ) : olderUnsearched ? (
              <>0<span className="chat-search-where"> in loaded messages</span></>
            ) : (
              <>0 results</>
            )}
          </span>
        ) : undefined}
      />
      {query.trim() && !hasResults && olderUnsearched && !searchingOlder && onSearchOlder && (
        <WordButton tone="ink" className="type-small shrink-0" onClick={onSearchOlder}>Search older</WordButton>
      )}
      <div className="chat-tools">
        {hasResults && (
          <>
            <ToolButton icon={ChevronUp} label="Previous match" title="Previous match (Shift+Enter)" onClick={onPrev} />
            <ToolButton icon={ChevronDown} label="Next match" title="Next match (Enter)" onClick={onNext} />
          </>
        )}
        <ToolButton icon={X} label="Close search" title="Close (Escape)" onClick={onClose} />
      </div>
    </div>
  );
}
