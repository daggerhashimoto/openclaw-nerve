/**
 * FileSearch: the search bar on top of the file tree, and the files and folders it finds.
 *
 * The list covers the tree instead of replacing it, so the tree is where it was once the search closes.
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, EllipsisVertical, Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { ExplorerIcon } from './ExplorerIcon';
import { FileRenameInput } from './FileRenameInput';
import { isComposing } from '@/lib/isComposing';
import type { FileSearchResult, FileSearchState } from './hooks/useFileSearch';
import type { TreeEntry } from './types';
import { cn } from '@/lib/utils';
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
  const [iconsReady, setIconsReady] = useState(false);

  // Load once for both lists. On failure, leave the slots blank rather than showing missing glyphs.
  useEffect(() => {
    document.fonts?.load('16px "Nerve Explorer"').then(
      (faces) => setIconsReady(faces.length > 0),
      () => setIconsReady(false),
    );
  }, []);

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
        <div role="search" className="shrink-0 border-b border-border px-[0.8rem] py-[0.6667rem]" aria-busy={search.slow || undefined}>
          <Input
            ref={inputRef}
            size={32}
            icon={Search}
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
            end={(
              <>
                {search.slow && <span className="type-small" aria-hidden="true">Searching</span>}
                <ToolButton icon={X} label="Close search" title="Close (Escape)" className="-mr-[0.5333rem]" onClick={onClose} />
              </>
            )}
          />
          <span role="status" className="sr-only">
            {search.slow ? 'Searching' : answer && !pending ? describeCount(answer.total) : ''}
          </span>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col" data-explorer-icons={iconsReady || undefined}>
        <div className={`flex min-h-0 flex-1 flex-col ${coversTree ? 'invisible' : ''}`}>{children}</div>
        {coversTree && (
          <div
            ref={scrollRef}
            className="file-results"
            // Scrolling the results puts a touch keyboard away, which covers half of them.
            onTouchMove={() => inputRef.current?.blur()}
          >
            {failed ? (
              <div role="alert" className="type-small px-[1.6rem] py-[0.8rem] text-red-text">
                <p className="mb-[0.5333rem]">Could not search the workspace.</p>
                <WordButton onClick={() => search.searchAgain()}>Retry</WordButton>
              </div>
            ) : answer && (
              <>
                {answer.results.length > 0 && (
                  <ul ref={listRef} aria-label="Search results" className="py-[0.5333rem]" onKeyDown={handleListKeyDown}>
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
    <div className="type-small space-y-[0.2667rem] px-[1.6rem] py-[0.8rem]">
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
  const lead = (
    <>
      {isDir && <span className="file-arrow" aria-hidden="true"><ChevronRight /></span>}
      <ExplorerIcon entry={entry} />
    </>
  );

  return (
    <li
      className="file-found"
      data-picked={selectedPath === entry.path || undefined}
      onContextMenu={(event) => onContextMenu(entry, event)}
    >
      {renamingPath === entry.path ? (
        <div className="file-found-main">
          {lead}
          <FileRenameInput value={renameValue} onChange={onRenameChange} onCommit={onRenameCommit} onCancel={onRenameCancel} />
        </div>
      ) : (
        <button
          type="button"
          className={cn('file-found-main focus-inside', !isDir && !opensInEditor(entry) && 'opacity-50')}
          title={entry.path}
          onClick={() => onOpen(entry)}
        >
          {lead}
          <span className="min-w-0 flex-1">
            <span className="block truncate">
              <MarkedText text={entry.name} offset={entry.path.length - entry.name.length} matches={result.matches} />
            </span>
            {folder && (
              <span className="type-small block truncate">
                <MarkedText text={folder} offset={0} matches={result.matches} />
              </span>
            )}
          </span>
        </button>
      )}
      {/* On a wide touch screen, too: a long press opens no menu here. */}
      {renamingPath !== entry.path && (
        <ToolButton
          icon={EllipsisVertical}
          label={`Open actions for ${entry.name}`}
          className={compact ? undefined : 'hidden pointer-coarse:inline-flex'}
          onClick={(event) => onOpenActions(entry, event.currentTarget.getBoundingClientRect())}
        />
      )}
    </li>
  );
}
