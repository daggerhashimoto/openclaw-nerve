import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FileTreeNode } from './FileTreeNode';
import type { TreeEntry } from './types';

const entry: TreeEntry = {
  name: 'package.json',
  path: 'package.json',
  type: 'file',
  children: null,
};

const directoryEntry: TreeEntry = {
  ...entry,
  type: 'directory',
  children: [],
};

type RenderNodeOverrides = Partial<{
  entry: TreeEntry;
  onOpenFile: (path: string) => void;
  compact: boolean;
  livePath: string | null;
  expandedPaths: Set<string>;
  renderChildren: boolean;
  onOpenActions: (entry: TreeEntry, anchorRect: DOMRect) => void;
  onContextMenu: (entry: TreeEntry, event: React.MouseEvent) => void;
  onSelect: (path: string) => void;
  onToggleDir: (path: string) => void;
}>;

function renderNode(overrides: RenderNodeOverrides = {}) {
  return render(
    <FileTreeNode
      entry={entry}
      depth={0}
      expandedPaths={new Set()}
      selectedPath={null}
      loadingPaths={new Set()}
      onToggleDir={vi.fn()}
      onOpenFile={vi.fn()}
      onTouchLongPress={vi.fn()}
      onSelect={vi.fn()}
      onContextMenu={vi.fn()}
      dragSourcePath={null}
      dropTargetPath={null}
      onDragStart={vi.fn()}
      onDragEnd={vi.fn()}
      onDragOverDirectory={vi.fn()}
      onDragLeaveDirectory={vi.fn()}
      onDropDirectory={vi.fn()}
      renamingPath={null}
      renameValue=""
      onRenameChange={vi.fn()}
      onRenameCommit={vi.fn()}
      onRenameCancel={vi.fn()}
      {...overrides}
    />,
  );
}

describe('FileTreeNode', () => {
  function rowGlyph(name: string, type: TreeEntry['type'] = 'file', expanded = false) {
    const { unmount } = renderNode({
      entry: { name, path: name, type },
      expandedPaths: new Set(expanded ? [name] : []),
    });
    const row = screen.getByRole('treeitem', { name });
    expect(row.textContent).toBe(name);
    const glyph = row.querySelector('[aria-hidden="true"][data-glyph]')?.getAttribute('data-glyph');
    expect(glyph).toBeTruthy();
    unmount();
    return glyph;
  }

  it('distinguishes a folder named like a file and reflects its expansion without changing its name', () => {
    const name = 'package.json';
    const closed = rowGlyph(name, 'directory');
    const open = rowGlyph(name, 'directory', true);
    expect(open).not.toBe(closed);
    expect([open, closed]).not.toContain(rowGlyph(name));
  });

  it('recognizes special names before their extensions, including multi-part dotfiles', () => {
    expect(rowGlyph('PACKAGE.JSON')).not.toBe(rowGlyph('data.json'));
    expect(rowGlyph('.env.production.local')).toBe(rowGlyph('.env'));
    expect(rowGlyph('.env.local')).not.toBe(rowGlyph('.other.local'));
    expect(rowGlyph('widget.test.TSX')).toBe(rowGlyph('component.tsx'));
  });

  it('opens a video or audio file, though the tree marks it binary', () => {
    for (const name of ['demo.mp4', 'standup.m4a']) {
      const onOpenFile = vi.fn();
      const { unmount } = renderNode({ entry: { name, path: `media/${name}`, type: 'file', binary: true }, onOpenFile });

      fireEvent.doubleClick(screen.getByTitle(`media/${name}`));

      expect(onOpenFile).toHaveBeenCalledWith(`media/${name}`);
      unmount();
    }
  });

  it('still leaves other binary files closed', () => {
    const onOpenFile = vi.fn();
    renderNode({ entry: { name: 'build.zip', path: 'build.zip', type: 'file', binary: true }, onOpenFile });

    fireEvent.doubleClick(screen.getByTitle('build.zip'));

    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('captures the touch pointer when starting a long press', () => {
    renderNode();

    const row = screen.getByTitle('package.json') as HTMLDivElement & {
      setPointerCapture?: (pointerId: number) => void;
    };
    row.setPointerCapture = vi.fn();

    fireEvent.pointerDown(row, {
      pointerType: 'touch',
      pointerId: 7,
      clientX: 20,
      clientY: 30,
    });

    expect(row.setPointerCapture).toHaveBeenCalledWith(7);
  });

  it('does not try to capture non-touch pointers', () => {
    renderNode();

    const row = screen.getByTitle('package.json') as HTMLDivElement & {
      setPointerCapture?: (pointerId: number) => void;
    };
    row.setPointerCapture = vi.fn();

    fireEvent.pointerDown(row, {
      pointerType: 'mouse',
      pointerId: 9,
      clientX: 20,
      clientY: 30,
    });

    expect(row.setPointerCapture).not.toHaveBeenCalled();
  });

  it('renders compact actions button that opens actions without selecting the row', () => {
    const onSelect = vi.fn();
    const onToggleDir = vi.fn();
    const onOpenActions = vi.fn();
    renderNode({
      entry: directoryEntry,
      compact: true,
      onSelect,
      onToggleDir,
      onOpenActions,
    });

    const label = `Open actions for ${directoryEntry.name}`;
    const button = screen.getByRole('button', { name: label });
    const anchorRect = {
      x: 1,
      y: 2,
      width: 3,
      height: 4,
      top: 1,
      left: 2,
      bottom: 5,
      right: 6,
      toJSON: () => ({}),
    } as DOMRect;
    Object.defineProperty(button, 'getBoundingClientRect', {
      value: () => anchorRect,
    });

    fireEvent.click(button);

    expect(onOpenActions).toHaveBeenCalledWith(directoryEntry, anchorRect);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onToggleDir).not.toHaveBeenCalled();
  });

  it('does not render compact actions button outside compact mode', () => {
    const onOpenActions = vi.fn();
    renderNode({ onOpenActions });

    const label = `Open actions for ${entry.name}`;
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('suppresses the browser context menu on the compact actions button', () => {
    const onContextMenu = vi.fn();
    renderNode({
      compact: true,
      onOpenActions: vi.fn(),
      onContextMenu,
    });

    const button = screen.getByRole('button', { name: `Open actions for ${entry.name}` });

    expect(fireEvent.contextMenu(button)).toBe(false);
    expect(onContextMenu).not.toHaveBeenCalled();
  });

  it('does not let Enter on the compact actions button trigger the row key handler', () => {
    const onToggleDir = vi.fn();
    renderNode({
      entry: directoryEntry,
      compact: true,
      onOpenActions: vi.fn(),
      onToggleDir,
    });

    const button = screen.getByRole('button', { name: `Open actions for ${directoryEntry.name}` });

    fireEvent.keyDown(button, { key: 'Enter' });

    expect(onToggleDir).not.toHaveBeenCalled();
  });

  it('uses a shrinkable filename region so compact actions remain accessible on narrow rows', () => {
    renderNode({
      compact: true,
      onOpenActions: vi.fn(),
    });

    expect(screen.getByText(entry.name)).toHaveClass('flex-1', 'min-w-0', 'truncate');
  });

  describe('live pane', () => {
    const crons: TreeEntry = { name: 'crons', path: 'crons', type: 'directory', children: [] };

    it('lights the file the running agent changed', () => {
      renderNode({ livePath: 'package.json' });
      expect(screen.getByRole('img', { name: 'Changed by the running agent' })).toHaveAttribute('data-state', 'live');
    });

    it('stays dark on other files and when nothing is live', () => {
      const { rerender } = renderNode({ livePath: 'crons/nightly-backup.json' });
      expect(screen.queryByRole('img', { name: /running agent/ })).not.toBeInTheDocument();
      rerender(<></>);
      renderNode({ livePath: null });
      expect(screen.queryByRole('img', { name: /running agent/ })).not.toBeInTheDocument();
    });

    it('lights a collapsed folder that contains the changed file', () => {
      renderNode({ entry: crons, livePath: 'crons/nightly-backup.json' });
      expect(screen.getByRole('img', { name: 'Contains a file changed by the running agent' })).toHaveAttribute('data-state', 'live');
    });

    it('leaves an expanded folder dark so the visible file carries the pane', () => {
      renderNode({ entry: crons, livePath: 'crons/nightly-backup.json', expandedPaths: new Set(['crons']), renderChildren: false });
      expect(screen.queryByRole('img', { name: /running agent/ })).not.toBeInTheDocument();
    });

    it('does not treat a sibling with a shared prefix as an ancestor', () => {
      renderNode({ entry: crons, livePath: 'crons-archive/old.json' });
      expect(screen.queryByRole('img', { name: /running agent/ })).not.toBeInTheDocument();
    });
  });
});
