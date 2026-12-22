/**
 * FileSearch: the search bar on top of the file tree, and the files and folders it finds.
 *
 * The list covers the tree instead of replacing it, so the tree is where it was once the search closes.
 */

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { ChevronRight, EllipsisVertical, Loader2, Search, X } from 'lucide-react';
import { FileRenameInput } from './FileRenameInput';
import { isComposing } from '@/lib/isComposing';
import type { FileSearchResult, FileSearchState } from './hooks/useFileSearch';
import type { TreeEntry } from './types';
import { opensInEditor } from './utils/fileTypes';

/** The most the server accepts. */
const MAX_SEARCH_TEXT_LENGTH = 1_000;

interface FileSearchProps {
  search: FileSearchState;
  /** The file tree. */
  children: ReactNode;
  compact: boolean;
  selectedPath: string | null;
  hiddenEntriesShown: boolean;
  onOpen: (entry: TreeEntry) => void;
  onClose: () => void;
  onContextMenu: (entry: TreeEntry, event: React.MouseEvent) => void;
  onOpenActions: (entry: TreeEntry, anchorRect: DOMRect) => void;
  renamingPath: string | null;
  renameValue: string;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
}

function toTreeEntry({ path, type, binary }: FileSearchResult): TreeEntry {
  return { name: path.slice(path.lastIndexOf('/') + 1), path, type, binary };
}

/** On a touch keyboard, Enter puts the keyboard away: it covers the results, and opening one takes a tap. */
function hasTouchKeyboard(): boolean {
  return typeof window.matchMedia === 'function' && (window.matchMedia('(pointer: coarse)')?.matches ?? false);
}

export function FileSearch({ search, children, onOpen, onClose, ...row }: FileSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  /** Enter was pressed before the answer to the current text arrived. */
  const openFirstRef = useRef(false);
  const { answer, coversTree, failed, isOpen, pending, text } = search;

  useLayoutEffect(() => {
    if (!isOpen) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [isOpen]);

  // The best result is on top, so another text starts there. The same text searched again stays where it is.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [text]);

  useEffect(() => {
    if (pending || !openFirstRef.current) return;
    openFirstRef.current = false;
    const first = answer?.results[0];
    if (first) onOpen(toTreeEntry(first));
  }, [answer, onOpen, pending]);

  // A rename that ends takes its field away, and the focus with it.
  const renamingResult = coversTree && row.renamingPath !== null;
  useEffect(() => {
    const searchField = inputRef.current;
    if (!renamingResult || !searchField) return;
    return () => {
      if (document.activeElement === document.body && !hasTouchKeyboard()) searchField.focus();
    };
  }, [renamingResult]);

  const rows = () => [...(listRef.current?.children ?? [])] as HTMLElement[];
  const focusRow = (target?: HTMLElement) => target?.querySelector('button')?.focus();

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusRow(rows()[0]);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (hasTouchKeyboard()) {
        event.currentTarget.blur();
      } else if (pending) {
        openFirstRef.current = true;
      } else if (answer?.results[0]) {
        onOpen(toTreeEntry(answer.results[0]));
      }
    }
  };

  const handleListKeyDown = (event: React.KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return;
    const all = rows();
    const current = all.findIndex((item) => item.contains(event.target as Node));
    if (event.key === 'ArrowDown') {
      focusRow(all[current + 1]);
    } else if (event.key === 'ArrowUp') {
      if (current > 0) focusRow(all[current - 1]);
      else inputRef.current?.focus();
    } else if (event.key === 'Home') {
      focusRow(all[0]);
    } else if (event.key === 'End') {
      focusRow(all[all.length - 1]);
    } else {
      // Typing goes on in the search field. It has the focus before the letter lands.
      if (event.key === 'Backspace' || (event.key.length === 1 && event.key !== ' ')) inputRef.current?.focus();
      return;
    }
    event.preventDefault();
  };

  return (
    <>
      {isOpen && (
        <div
          role="search"
          className="flex min-h-[var(--row-unit)] shrink-0 items-center gap-2 border-b border-border bg-card pl-3 pr-1"
        >
          {search.slow
            ? <Loader2 size={14} className="shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            : <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
          <input
            ref={inputRef}
            type="text"
            value={search.query}
            onChange={(event) => {
              openFirstRef.current = false;
              search.setQuery(event.target.value);
            }}
            onKeyDown={handleInputKeyDown}
            onBlur={() => { openFirstRef.current = false; }}
            placeholder="Search files"
            aria-label="Search files and folders"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            enterKeyHint="search"
            maxLength={MAX_SEARCH_TEXT_LENGTH}
            spellCheck={false}
            className={`min-w-0 flex-1 rounded-[3px] border border-input bg-background px-2 text-foreground outline-none transition-colors duration-[120ms] placeholder:text-muted-foreground focus-visible:border-ring ${
              row.compact ? 'h-9 text-[16px]' : 'h-[1.467rem] text-[0.867rem]'
            }`}
          />
          <button
            type="button"
            onClick={onClose}
            className="shell-icon-button shrink-0 px-0"
            title="Close (Escape)"
            aria-label="Close search"
          >
            <X size={14} />
          </button>
          <span role="status" className="sr-only">
            {search.slow ? 'Searching' : answer && !pending ? describeCount(answer.total) : ''}
          </span>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className={`flex min-h-0 flex-1 flex-col ${coversTree ? 'invisible' : ''}`}>{children}</div>
        {coversTree && (
          <div
            ref={scrollRef}
            className="absolute inset-0 overflow-y-auto overflow-x-hidden"
            // Scrolling the results puts a touch keyboard away, which covers half of them.
            onTouchMove={() => inputRef.current?.blur()}
          >
            {failed ? (
              <div role="alert" className="px-3 py-2 text-[0.8rem] text-destructive">
                Could not search the workspace.
                <button
                  type="button"
                  onClick={() => search.searchAgain()}
                  className="mt-1 -ml-2 flex min-h-[var(--row-unit)] items-center rounded-[3px] px-2 text-[0.867rem] text-foreground transition-colors duration-[120ms] hover:bg-raised"
                >
                  Retry
                </button>
              </div>
            ) : answer && (
              <>
                {answer.results.length > 0 && (
                  <ul ref={listRef} aria-label="Search results" onKeyDown={handleListKeyDown}>
                    {answer.results.map((result) => (
                      <FileSearchRow key={result.path} result={result} onOpen={onOpen} {...row} />
                    ))}
                  </ul>
                )}
                <FileSearchNotes answer={answer} hiddenEntriesShown={row.hiddenEntriesShown} />
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function describeCount(total: number): string {
  if (total === 0) return 'No results';
  return total === 1 ? '1 result' : `${total.toLocaleString()} results`;
}

/** What the list alone does not tell: that it is empty, longer than shown, or not the whole workspace. */
function FileSearchNotes({ answer, hiddenEntriesShown }: {
  answer: NonNullable<FileSearchState['answer']>;
  hiddenEntriesShown: boolean;
}) {
  const { results, scope, total, truncated } = answer;
  const notes: string[] = [];
  if (total > results.length) notes.push(`Showing the best ${results.length} of ${total.toLocaleString()}. Type more to narrow them down.`);
  if (truncated) notes.push('This workspace is too large to search all of it.');
  if (scope === 'top-level') notes.push('Only the files at the top of this workspace can be searched.');
  if (total === 0 && !hiddenEntriesShown) notes.push('Hidden files are left out. You can show them in Settings.');
  if (total > 0 && notes.length === 0) return null;
  return (
    <div className="space-y-1 px-3 py-2 text-[0.8rem] text-muted-foreground">
      {total === 0 && <p className="text-foreground">No matching files or folders.</p>}
      {notes.map((note) => <p key={note}>{note}</p>)}
    </div>
  );
}

/** A stretch of a path, with what matched in it marked. `offset` is where it starts in the path. */
function MarkedText({ text, offset, matches }: { text: string; offset: number; matches: Array<[number, number]> }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [matchStart, matchEnd] of matches) {
    const start = Math.max(0, matchStart - offset);
    const end = Math.min(text.length, matchEnd - offset);
    if (end <= start) continue;
    parts.push(text.slice(at, start), <mark key={start} className="search-highlight">{text.slice(start, end)}</mark>);
    at = end;
  }
  return <>{parts}{text.slice(at)}</>;
}

type FileSearchRowProps = Omit<FileSearchProps, 'search' | 'children' | 'onClose' | 'hiddenEntriesShown'> & {
  result: FileSearchResult;
};

function FileSearchRow({
  result, compact, selectedPath, onOpen, onContextMenu, onOpenActions,
  renamingPath, renameValue, onRenameChange, onRenameCommit, onRenameCancel,
}: FileSearchRowProps) {
  const entry = toTreeEntry(result);
  const isDir = entry.type === 'directory';
  const folder = entry.path.slice(0, -entry.name.length - 1);
  // As in the tree: a chevron and more weight say folder.
  const lead = isDir
    ? <ChevronRight className="shrink-0 text-muted-foreground" size={14} />
    : <span className="w-3.5 shrink-0" />;
  const height = compact ? 'min-h-[4rem]' : 'min-h-[2.933rem]';

  return (
    <li
      className={`flex items-center transition-colors duration-[120ms] hover:bg-raised ${selectedPath === entry.path ? 'bg-raised' : ''}`}
      onContextMenu={(event) => onContextMenu(entry, event)}
    >
      {renamingPath === entry.path ? (
        <div className={`flex min-w-0 flex-1 items-center gap-1.5 px-2 ${height}`}>
          {lead}
          <FileRenameInput value={renameValue} onChange={onRenameChange} onCommit={onRenameCommit} onCancel={onRenameCancel} />
        </div>
      ) : (
        <button
          type="button"
          className={`flex min-w-0 flex-1 items-center gap-1.5 px-2 text-left focus-visible:outline-offset-[-2px] ${height} ${
            isDir || opensInEditor(entry) ? '' : 'opacity-50'
          }`}
          title={entry.path}
          onClick={() => onOpen(entry)}
        >
          {lead}
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-[0.867rem] leading-5 text-foreground ${isDir ? 'font-medium' : ''}`}>
              <MarkedText text={entry.name} offset={entry.path.length - entry.name.length} matches={result.matches} />
            </span>
            {folder && (
              <span className="block truncate text-[0.8rem] leading-4 text-muted-foreground">
                <MarkedText text={folder} offset={0} matches={result.matches} />
              </span>
            )}
          </span>
        </button>
      )}
      {/* On a wide touch screen, too: a long press opens no menu here. */}
      {renamingPath !== entry.path && (
        <button
          type="button"
          className={`h-[44px] w-[44px] shrink-0 place-items-center rounded-[3px] p-0 text-muted-foreground transition-colors duration-[120ms] hover:text-foreground ${
            compact ? 'grid' : 'hidden [@media(pointer:coarse)]:grid'
          }`}
          aria-label={`Open actions for ${entry.name}`}
          title={`Open actions for ${entry.name}`}
          onClick={(event) => onOpenActions(entry, event.currentTarget.getBoundingClientRect())}
        >
          <EllipsisVertical size={16} />
        </button>
      )}
    </li>
  );
}
