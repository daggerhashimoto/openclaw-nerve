import { useEffect, useRef } from 'react';
import { ChevronRight, ChevronDown, EllipsisVertical } from 'lucide-react';
import { ExplorerIcon } from './ExplorerIcon';
import { FileRenameInput } from './FileRenameInput';
import { opensInEditor } from './utils/fileTypes';
import type { TreeEntry } from './types';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';

const LONG_PRESS_MS = 450;
const MOVE_TOLERANCE_PX = 10;

interface FileTreeNodeProps {
  entry: TreeEntry;
  depth: number;
  expandedPaths: Set<string>;
  selectedPath: string | null;
  /** The file open in the center column; its row is tinted. */
  openPath?: string | null;
  /** A folder that something else showed here, such as a link or the search: its row is tinted too. */
  pointedOut?: boolean;
  /** The row that Tab reaches. The arrow keys move on from there. */
  tabStop?: boolean;
  loadingPaths: Set<string>;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
  onTouchLongPress?: (entry: TreeEntry, touchPoint: { x: number; y: number }) => void;
  onSelect: (path: string) => void;
  onContextMenu: (entry: TreeEntry, event: React.MouseEvent) => void;
  dragSourcePath: string | null;
  dropTargetPath: string | null;
  onDragStart: (entry: TreeEntry, event: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOverDirectory: (entry: TreeEntry, event: React.DragEvent) => void;
  onDragLeaveDirectory: (entry: TreeEntry, event: React.DragEvent) => void;
  onDropDirectory: (entry: TreeEntry, event: React.DragEvent) => void;
  renamingPath: string | null;
  renameValue: string;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  renderChildren?: boolean;
  compact?: boolean;
  onOpenActions?: (entry: TreeEntry, anchorRect: DOMRect) => void;
  /** An entry waits for the folder it moves to, and this one can take it. */
  onMoveHere?: (path: string) => void;
  /** Path the running agent last changed; that row carries a blue lamp. */
  livePath?: string | null;
}

export function FileTreeNode({
  entry,
  depth,
  expandedPaths,
  selectedPath,
  openPath = null,
  pointedOut = false,
  tabStop = true,
  loadingPaths,
  onToggleDir,
  onOpenFile,
  onTouchLongPress,
  onSelect,
  onContextMenu,
  dragSourcePath,
  dropTargetPath,
  onDragStart,
  onDragEnd,
  onDragOverDirectory,
  onDragLeaveDirectory,
  onDropDirectory,
  renamingPath,
  renameValue,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  renderChildren = true,
  compact,
  onOpenActions,
  onMoveHere,
  livePath = null,
}: FileTreeNodeProps) {
  const longPressTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const activeTouchPointerIdRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);

  const isDir = entry.type === 'directory';
  const isExpanded = expandedPaths.has(entry.path);
  const isSelected = selectedPath === entry.path;
  const isOpen = !isDir && openPath === entry.path;
  // The lamp sits on the changed file, or on the nearest visible ancestor:
  // a collapsed folder lights when the changed file is somewhere inside it.
  const isLiveFile = livePath === entry.path;
  const isLiveFolder = isDir && !isExpanded && livePath !== null && livePath.startsWith(`${entry.path}/`);
  const isLoading = loadingPaths.has(entry.path);
  const isRenaming = renamingPath === entry.path;
  const canDrag = entry.path !== '.trash' && !isRenaming;
  const isDropTarget = isDir && dropTargetPath === entry.path;
  const isDragSource = dragSourcePath === entry.path;
  const showCompactActions = compact && onOpenActions && !isRenaming;

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartRef.current = null;
    activeTouchPointerIdRef.current = null;
  };

  useEffect(() => () => clearLongPress(), []);

  const handleClick = () => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    if (isRenaming) return;
    onSelect(entry.path);
    if (isDir) {
      onToggleDir(entry.path);
    }
  };

  const canOpen = opensInEditor(entry);

  const handleDoubleClick = () => {
    if (canOpen && !isRenaming) {
      onOpenFile(entry.path);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // The rename field and the buttons in the row keep their own keys
    if (isRenaming || (e.target as Element).closest('button, input')) return;
    if (e.key === 'Enter') {
      if (isDir) {
        onSelect(entry.path);
        onToggleDir(entry.path);
      } else if (canOpen) {
        onOpenFile(entry.path);
      }
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    longPressTriggeredRef.current = false;
    clearLongPress();
    if (event.pointerType !== 'touch' || isRenaming || !onTouchLongPress) return;
    activeTouchPointerIdRef.current = event.pointerId;
    touchStartRef.current = { x: event.clientX, y: event.clientY };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in some test environments.
    }
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true;
      longPressTimerRef.current = null;
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch' || !touchStartRef.current || activeTouchPointerIdRef.current !== event.pointerId) return;
    const dx = Math.abs(event.clientX - touchStartRef.current.x);
    const dy = Math.abs(event.clientY - touchStartRef.current.y);
    if (dx > MOVE_TOLERANCE_PX || dy > MOVE_TOLERANCE_PX) {
      longPressTriggeredRef.current = false;
      clearLongPress();
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch' || activeTouchPointerIdRef.current !== event.pointerId) return;
    if (longPressTriggeredRef.current && onTouchLongPress) {
      onTouchLongPress(entry, { x: event.clientX, y: event.clientY });
    }
    clearLongPress();
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && activeTouchPointerIdRef.current === event.pointerId) {
      longPressTriggeredRef.current = false;
      clearLongPress();
    }
  };

  const handleActionsClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onOpenActions?.(entry, event.currentTarget.getBoundingClientRect());
  };

  const handleActionsPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.stopPropagation();
  };

  const handleActionsMouseDown = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
  };

  const handleActionsKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    event.stopPropagation();
  };

  const handleActionsContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      role="treeitem"
      aria-expanded={isDir ? isExpanded : undefined}
      aria-selected={isSelected}
      className={renderChildren ? undefined : 'h-full'}
    >
      <div
        className={cn('file-row focus-inside', !canOpen && entry.binary && 'opacity-50', isDragSource && 'opacity-50')}
        data-open={isOpen || undefined}
        data-picked={(isDir ? pointedOut : isSelected) || undefined}
        data-drop={isDropTarget || undefined}
        data-tree-path={entry.path}
        style={{ '--depth': depth } as React.CSSProperties}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onContextMenu={(e) => {
          if (longPressTriggeredRef.current) {
            // Keep the flag set here so a follow-up synthetic click is still swallowed.
            // The next pointerdown or the real click handler clears stale suppression.
            e.preventDefault();
            return;
          }
          onContextMenu(entry, e);
        }}
        onDragStart={(e) => onDragStart(entry, e)}
        onDragEnd={onDragEnd}
        onDragOver={isDir ? (e) => onDragOverDirectory(entry, e) : undefined}
        onDragLeave={isDir ? (e) => onDragLeaveDirectory(entry, e) : undefined}
        onDrop={isDir ? (e) => onDropDirectory(entry, e) : undefined}
        draggable={canDrag}
        tabIndex={tabStop ? 0 : -1}
        title={entry.path}
      >
        {isDir && (
          <span className="file-arrow" data-loading={isLoading || undefined} aria-hidden="true">
            {isExpanded ? <ChevronDown /> : <ChevronRight />}
          </span>
        )}

        <ExplorerIcon entry={entry} expanded={isExpanded} />
        {/* Name */}
        {isRenaming ? (
          <FileRenameInput value={renameValue} onChange={onRenameChange} onCommit={onRenameCommit} onCancel={onRenameCancel} />
        ) : (
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        )}
        {(isLiveFile || isLiveFolder) && (
          <Lamp
            state="live"
            label={isLiveFile ? 'Changed by the running agent' : 'Contains a file changed by the running agent'}
          />
        )}
        {onMoveHere && (
          <WordButton
            tone="info"
            className="type-small shrink-0 text-info"
            aria-label={`Move to ${entry.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onMoveHere(entry.path);
            }}
          >
            Move here
          </WordButton>
        )}
        {showCompactActions && (
          <ToolButton
            icon={EllipsisVertical}
            label={`Open actions for ${entry.name}`}
            className="-mr-[1.0667rem] ml-auto"
            draggable={false}
            onClick={handleActionsClick}
            onPointerDown={handleActionsPointerDown}
            onMouseDown={handleActionsMouseDown}
            onKeyDown={handleActionsKeyDown}
            onContextMenu={handleActionsContextMenu}
          />
        )}
      </div>

      {/* Children */}
      {renderChildren && isDir && isExpanded && entry.children && (
        <div role="group">
          {entry.children.map((child) => (
            <FileTreeNode
              key={child.path}
              entry={child}
              depth={depth + 1}
              expandedPaths={expandedPaths}
              selectedPath={selectedPath}
              openPath={openPath}
              loadingPaths={loadingPaths}
              onToggleDir={onToggleDir}
              onOpenFile={onOpenFile}
              onTouchLongPress={onTouchLongPress}
              onSelect={onSelect}
              onContextMenu={onContextMenu}
              dragSourcePath={dragSourcePath}
              dropTargetPath={dropTargetPath}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onDragOverDirectory={onDragOverDirectory}
              onDragLeaveDirectory={onDragLeaveDirectory}
              onDropDirectory={onDropDirectory}
              renamingPath={renamingPath}
              renameValue={renameValue}
              onRenameChange={onRenameChange}
              onRenameCommit={onRenameCommit}
              onRenameCancel={onRenameCancel}
              compact={compact}
              onOpenActions={onOpenActions}
              livePath={livePath}
            />
          ))}
        </div>
      )}
    </div>
  );
}
