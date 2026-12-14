/**
 * MemoryItem: single memory row with edit and delete actions.
 *
 * Displays a memory item with type-specific styling. Sections are
 * collapsible (click to toggle). Daily entries and sections have
 * an edit button on hover. Delete button appears on hover for all items.
 *
 * Supports optimistic update states:
 * - pending: Shows spinner, muted styling
 * - failed: Red highlight, shows error state
 * - deleting: Dimmed while the delete settles
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Trash2, Pencil, Loader2, AlertCircle, ChevronRight, EllipsisVertical, Folder, FolderOpen } from 'lucide-react';
import type { Memory } from '@/types';

interface MemoryItemProps {
  memory: Memory;
  query?: string;
  onDelete: (text: string, type: Memory['type'], date?: string) => void;
  onEdit?: (text: string, type: Memory['type'], date?: string) => void;
  /** For sections: whether the section is expanded */
  isExpanded?: boolean;
  /** For sections: callback to toggle expand/collapse */
  onToggleExpand?: () => void;
  /** For sections: number of items under this section */
  itemCount?: number;
  /** Compact mode for mobile/topbar dropdown; uses kebab actions instead of hover actions. */
  compact?: boolean;
}

const monthDay = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' });

/** Daily filenames can include an HHMM suffix. Keep the source date for editing and searching. */
function DailyLabel({ text, date }: Memory) {
  const parts = date?.match(/^(\d{4}-\d{2}-\d{2})(?:-(\d\d)(\d\d))?$/);
  const day = parts && new Date(parts[1]);
  if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== parts[1]) {
    return <span className="ws-clamp">{date && date !== text && `${date} · `}{text}</span>;
  }
  const year = day.getUTCFullYear();
  const label = !text || text === date || text === parts[1] ? weekday.format(day) : text;
  return (
    <>
      <time className="memory-date" dateTime={parts[1]} title={date}>
        {monthDay.format(day)}
        {year !== new Date().getUTCFullYear() && <span>{year}</span>}
        {parts[2] && <span>{parts[2]}:{parts[3]}</span>}
      </time>
      <span className="ws-clamp" title={label}>{label}</span>
    </>
  );
}

function NotePreview({ text, query, expanded }: { text: string; query: string; expanded: boolean }) {
  if (!query) return text;
  const lower = text.toLowerCase();
  const match = lower.indexOf(query);
  if (match < 0) return text;
  let at = match;
  let end = match + query.length;
  // A character such as İ can expand when lowercased. Map both edges back
  // to whole characters in the original string before highlighting it.
  if (lower.length !== text.length) {
    let original = 0;
    let folded = 0;
    for (const char of text) {
      if (folded <= match) at = original;
      original += char.length;
      folded += char.toLowerCase().length;
      if (folded >= match + query.length) {
        end = original;
        break;
      }
    }
  }
  // The match may be hundreds of words past the visible preview.
  const boundary = text.lastIndexOf(' ', at - 10) + 1;
  const start = expanded || at < 24 ? 0 : Math.max(at - 18, boundary);
  return <>{start > 0 && '…'}{text.slice(start, at)}<mark>{text.slice(at, end)}</mark>{text.slice(end)}</>;
}

function MemoryItemInner({ memory, onDelete, onEdit, isExpanded, onToggleExpand, itemCount, compact = false, query = '' }: MemoryItemProps) {
  const [reading, setReading] = useState(false);
  const canRead = memory.type === 'item' && memory.text.length > 52;
  const handleDelete = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (memory.pending || memory.deleting) return;
    onDelete(memory.text, memory.type, memory.date);
  }, [memory.pending, memory.deleting, memory.text, memory.type, memory.date, onDelete]);

  // Sections and daily files open their own editor; an item opens the section that holds it
  // (the list hands items an onEdit that already points at the parent section).
  const handleEdit = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (memory.pending || memory.deleting) return;
    if (onEdit) {
      onEdit(memory.text, memory.type, memory.date);
    }
  }, [memory.pending, memory.deleting, memory.text, memory.type, memory.date, onEdit]);

  const handleClick = useCallback(() => {
    if (memory.pending || memory.deleting) return;
    if (canRead) {
      setReading(open => !open);
      return;
    }
    // Sections toggle collapse on click
    if (memory.type === 'section' && onToggleExpand) {
      onToggleExpand();
      return;
    }
    // Daily entries open editor on click
    if (memory.type === 'daily' && onEdit) {
      onEdit(memory.text, memory.type, memory.date);
    }
  }, [memory.pending, memory.deleting, memory.type, memory.text, memory.date, onToggleExpand, onEdit, canRead]);

  const isClickable =
    canRead || (memory.type === 'section' && onToggleExpand) ||
    (memory.type === 'daily' && onEdit);

  const isEditable = Boolean(onEdit);
  const editTitle = memory.type === 'item' ? 'Edit in section' : memory.type === 'daily' ? 'Edit entry' : 'Edit section';

  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!compact || !actionsOpen) return;

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (actionsRef.current?.contains(target)) return;
      setActionsOpen(false);
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || actionsRef.current?.closest('[hidden], [inert]')) return;
      event.preventDefault();
      setActionsOpen(false);
      actionsRef.current?.querySelector('button')?.focus();
    };
    actionsRef.current?.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
    document.addEventListener('keydown', handleEscape, true);
    document.addEventListener('mousedown', handleOutsideClick);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
      document.removeEventListener('mousedown', handleOutsideClick);
    };
  }, [compact, actionsOpen]);

  const handleKebabToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setActionsOpen(prev => !prev);
  }, []);

  const handleEditFromMenu = useCallback((e: React.MouseEvent) => {
    handleEdit(e);
    setActionsOpen(false);
  }, [handleEdit]);

  const handleDeleteFromMenu = useCallback((e: React.MouseEvent) => {
    handleDelete(e);
    setActionsOpen(false);
  }, [handleDelete]);

  // Optimistic state styling
  const stateClasses = memory.deleting
    ? 'opacity-50'
    : memory.failed
      ? 'bg-destructive/10'
      : memory.pending
        ? 'opacity-70'
        : '';

  const Trigger = isClickable ? 'button' : 'span';
  const ghostAction = `grid ${compact ? 'size-[44px]' : 'size-6'} shrink-0 place-items-center rounded-[3px] text-muted-foreground transition-colors duration-[120ms] hover:bg-raised`;

  return (
    <div
      className={`memory-row group relative flex min-h-[var(--row-unit)] items-center gap-2 pl-3 pr-1.5 text-[0.867rem] transition-colors duration-[120ms] hover:bg-raised focus-visible:bg-raised ${
        isClickable && !memory.pending && !memory.deleting ? 'cursor-pointer' : ''
      } ${stateClasses}`}
      data-memory={memory.type}
    >
      <Trigger
        type={isClickable ? 'button' : undefined}
        onClick={isClickable ? handleClick : undefined}
        aria-expanded={memory.type === 'section' ? isExpanded : canRead ? reading : undefined}
        className="memory-main flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        {memory.type === 'section' ? (
          <>
            {isExpanded ? <FolderOpen size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
            <span title={memory.text} className="ws-clamp min-w-0 flex-1 truncate font-medium text-foreground">
              {memory.text}
            </span>
            {typeof itemCount === 'number' && itemCount > 0 && (
              <span className="ws-count">
                {itemCount}
              </span>
            )}
            <ChevronRight size={14} aria-hidden="true" />
          </>
        ) : memory.type === 'daily' ? (
          <DailyLabel {...memory} />
        ) : (
          <>
            <span className="memory-copy"><NotePreview text={memory.text} query={query} expanded={!canRead || reading} /></span>
            {canRead && <ChevronRight size={14} aria-hidden="true" />}
          </>
        )}
      </Trigger>

      {/* Status indicators for optimistic updates */}
      {memory.pending && (
        <span className="shrink-0 text-muted-foreground animate-spin">
          <Loader2 size={14} />
        </span>
      )}
      {memory.failed && (
        <span className="shrink-0 text-destructive" title="Operation failed">
          <AlertCircle size={14} />
        </span>
      )}

      {!memory.pending && !memory.deleting && (
        compact ? (
          <div ref={actionsRef} className="relative shrink-0">
            <button
              onClick={handleKebabToggle}
              className={`${ghostAction} hover:text-foreground`}
              title="Memory actions"
              aria-label="Memory actions"
              aria-expanded={actionsOpen}
            >
              <EllipsisVertical size={14} />
            </button>

            {actionsOpen && (
              <div className="ws-popover absolute right-0 top-full z-20 mt-1 flex items-center gap-0.5 rounded-[3px] border border-border bg-popover p-0.5 nerve-menu-shadow">
                {isEditable && (
                  <button
                    onClick={handleEditFromMenu}
                    className={`${ghostAction} hover:text-foreground`}
                    title={editTitle}
                    aria-label="Edit memory"
                  >
                    <Pencil size={14} />
                  </button>
                )}
                <button
                  onClick={handleDeleteFromMenu}
                  className={`${ghostAction} hover:text-destructive`}
                  title="Delete memory"
                  aria-label="Delete memory"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Edit button: revealed on hover or focus for editable items */}
            {isEditable && (
              <button
                onClick={handleEdit}
                className={`${ghostAction} opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100`}
                title={editTitle}
                aria-label="Edit memory"
              >
                <Pencil size={14} />
              </button>
            )}
            {/* Delete button: revealed on hover or focus (not when pending/deleting) */}
            <button
              onClick={handleDelete}
              className={`${ghostAction} opacity-0 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100`}
              title="Delete memory"
            >
              <Trash2 size={14} />
            </button>
          </>
        )
      )}
    </div>
  );
}

/** Single memory entry row with expand, edit, and delete controls. */
export const MemoryItem = memo(MemoryItemInner, (prev, next) =>
  prev.query === next.query &&
  prev.memory.text === next.memory.text &&
  prev.memory.date === next.memory.date &&
  prev.memory.type === next.memory.type &&
  prev.memory.pending === next.memory.pending &&
  prev.memory.failed === next.memory.failed &&
  prev.memory.deleting === next.memory.deleting &&
  prev.isExpanded === next.isExpanded &&
  prev.itemCount === next.itemCount &&
  prev.compact === next.compact &&
  prev.onEdit === next.onEdit &&
  prev.onDelete === next.onDelete
);
