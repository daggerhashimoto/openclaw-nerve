import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';
import { loadedTree } from '@/features/file-browser/hooks/useFileTree';
import { taskReads } from '@/features/kanban/lib/boardReads';
import { useBackHandler } from '@/hooks/useBackHandler';
import { Bot, BookOpen, Command as CommandIcon, FileText, ListChecks, MessageSquare, MessagesSquare, Search } from 'lucide-react';
import { Dialog, DialogPortal } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Keycap } from '@/components/ui/Keycap';
import { WordButton } from '@/components/ui/WordButton';
import { MODAL_DIALOG_SELECTOR } from '@/lib/modalDialog';
import { filterCommands } from './commands';
import type { Command } from './types';
import { searchLoaded, type WorkspaceSearch } from './workspaceResults';
import { coverage, useWorkspaceSources } from './useWorkspaceSources';
import './palette.css';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: Command[];
  workspace?: WorkspaceSearch;
}

const CATEGORY_LABELS: Record<string, string> = {
  sessions: 'Chats',
  exact: 'Exact matches',
  agents: 'Agents',
  paths: 'Files',
  memories: 'Memory',
  messages: 'Messages',
  tasks: 'Task titles',
  actions: 'Actions',
  navigation: 'Go to',
  kanban: 'Tasks',
  settings: 'Settings',
  appearance: 'Appearance',
  voice: 'Voice',
};

const RESULT_ICONS: Partial<Record<NonNullable<Command['category']>, typeof CommandIcon>> = {
  agents: Bot, sessions: MessagesSquare, messages: MessageSquare, paths: FileText, memories: BookOpen, tasks: ListChecks,
};

const RESULTS_PER_GROUP = 30;

type PaletteRow = Command & { expandGroup?: string };
function pageResults(rows: Command[], limits: Record<string, number>, chosen: string | null): PaletteRow[] {
  // Each source gets its own page. A broad file match must never bury task
  // and memory results, or displace an already selected row on refresh.
  const shown: PaletteRow[] = [];
  const counts = new Map<string, number>();
  const more = new Set<string>();
  for (const row of rows) {
    const group = row.exact ? 'exact' : row.category ?? 'actions';
    const count = (counts.get(group) ?? 0) + 1;
    counts.set(group, count);
    if (count <= (limits[group] ?? RESULTS_PER_GROUP) || row.id === chosen) {
      shown.push(row);
    } else if (!more.has(group)) {
      more.add(group);
      shown.push({
        id: 'more-' + group, label: 'Show more ' + CATEGORY_LABELS[group].toLowerCase(),
        category: row.category, exact: row.exact, expandGroup: group, action: () => {},
      });
    }
  }
  return shown;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])';
const INCOMING_CALL_SHEET_SELECTOR = '[data-testid="incoming-call-sheet"]';

function getEnabledFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((el) => !el.matches(':disabled'));
}

const noSubscription = () => () => {};

/** Watch already loaded rows only during a workspace query. This starts no network reads. */
function useLoadedWorkspace(source: WorkspaceSearch | undefined, searching: boolean) {
  const active = searching ? source : undefined;
  const loadedEntries = useSyncExternalStore(active?.tree.subscribe ?? noSubscription,
    () => active && loadedTree(active.tree, active.agent));
  const loadedTasks = useSyncExternalStore(active?.showTasks ? taskReads.watchLoaded : noSubscription,
    () => active?.showTasks ? taskReads.loadedRows() : undefined);
  return useMemo(() => source && { ...source, loadedEntries, loadedTasks }, [source, loadedEntries, loadedTasks]);
}

/** Cmd+K command palette overlay with fuzzy search. */
export function CommandPalette({ open, onClose, commands, workspace: source }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const workspace = useLoadedWorkspace(source, open && !!query.trim());
  const [position, setSelectedIndex] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [usingKeyboard, setUsingKeyboard] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const lastMousePos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  // Android hardware back closes the palette instead of leaving the installed app.
  useBackHandler(open, handleClose);

  const sources = useWorkspaceSources(open && query.trim() ? workspace : undefined);
  const history = workspace?.history;
  const [limits, setLimits] = useState<Record<string, number>>({});
  const matches = useMemo(() => workspace && open
    ? searchLoaded(commands, query, workspace, sources)
    : filterCommands(commands, query), [commands, query, open, workspace, sources]);
  const filtered = useMemo<PaletteRow[]>(() => workspace && open && query.trim()
    ? pageResults(matches, limits, chosen) : matches, [workspace, open, query, matches, limits, chosen]);
  // Late arrivals may reorder a group. Keep the original action under Enter.
  // If the selected row disappears, require another selection before running anything.
  if (workspace && open && !chosen && filtered.length) setChosen(filtered[0].id);
  const selectedIndex = workspace && chosen ? filtered.findIndex(row => row.id === chosen) : position;
  const select = useCallback((index: number) => {
    setSelectedIndex(index);
    if (workspace) setChosen(filtered[index]?.id ?? null);
  }, [workspace, filtered]);
  const pendingAction = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ran = useRef(false);

  const handleDocumentKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      e.preventDefault();
      onCloseRef.current();
      return;
    }

    if (e.key !== 'Tab' || !dialogRef.current) return;
    const dialog = dialogRef.current;
    // Suspend the palette focus trap if another modal dialog is open over it.
    const hasOtherModal = Array.from(document.querySelectorAll(MODAL_DIALOG_SELECTOR))
      .some((modal) => modal !== dialog);
    if (hasOtherModal) return;

    const dialogFocusables = getEnabledFocusables(dialog);
    const callSheet = document.querySelector<HTMLElement>(INCOMING_CALL_SHEET_SELECTOR);
    const callSheetFocusables = callSheet ? getEnabledFocusables(callSheet) : [];
    const focusableElements = [...dialogFocusables, ...callSheetFocusables];

    if (focusableElements.length === 0) {
      e.preventDefault();
      dialog.focus();
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const inDialog = Boolean(active && dialog.contains(active));
    const inCallSheet = Boolean(active && callSheet?.contains(active));

    if (!active || (!inDialog && !inCallSheet)) {
      e.preventDefault();
      (e.shiftKey ? lastElement : firstElement).focus();
      return;
    }

    if (inDialog) {
      const firstDialogEl = dialogFocusables[0];
      const lastDialogEl = dialogFocusables[dialogFocusables.length - 1];
      if (e.shiftKey && (active === firstDialogEl || active === dialog)) {
        e.preventDefault();
        (callSheetFocusables[callSheetFocusables.length - 1] ?? lastDialogEl ?? dialog).focus();
      } else if (!e.shiftKey && active === lastDialogEl) {
        e.preventDefault();
        (callSheetFocusables[0] ?? firstDialogEl ?? dialog).focus();
      }
      return;
    }

    // Active element is inside the incoming call sheet: let native Tab move within
    // the sheet and wrap cleanly back into the palette at the sheet boundaries.
    const firstCallEl = callSheetFocusables[0];
    const lastCallEl = callSheetFocusables[callSheetFocusables.length - 1];
    if (e.shiftKey && active === firstCallEl) {
      e.preventDefault();
      (dialogFocusables[dialogFocusables.length - 1] ?? lastCallEl).focus();
    } else if (!e.shiftKey && active === lastCallEl) {
      e.preventDefault();
      (dialogFocusables[0] ?? firstCallEl).focus();
    }
  }, []);

  // Reset state, save/restore focus, and trap Tab while open
  useEffect(() => {
    if (!open) return;

    ran.current = false;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on open transition
    setQuery('');
    setLimits({});
    setChosen(null);
    setSelectedIndex(0);
    document.addEventListener('keydown', handleDocumentKeyDown);
    const id = setTimeout(() => inputRef.current?.focus(), 50);

    return () => {
      clearTimeout(id);
      document.removeEventListener('keydown', handleDocumentKeyDown);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open, handleDocumentKeyDown]);

  // Keep selectedIndex inside the bounds of the current filtered list.
  // Typing a narrower query can shrink filtered below selectedIndex, leaving
  // Enter pointed at undefined. The Math.max(0, ...) outer guard also catches
  // the empty-list case (filtered.length === 0 -> min is -1 without it).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clamp converges and only runs when filtered.length changes
    setSelectedIndex(i => Math.max(0, Math.min(i, filtered.length - 1)));
  }, [filtered.length]);

  // Cancel any scheduled action on unmount.
  useEffect(() => () => {
    if (pendingAction.current !== null) clearTimeout(pendingAction.current);
  }, []);

  // Scroll selected item into view
  useEffect(() => {
    const list = listRef.current;
    const selected = list?.querySelector('[data-selected="true"]') as HTMLElement;
    if (selected) {
      selected.scrollIntoView?.({ block: 'nearest' });
    }
  }, [selectedIndex, chosen]);

  const executeCommand = useCallback((cmd: PaletteRow) => {
    const group = cmd.expandGroup;
    if (group) {
      const count = limits[group] ?? RESULTS_PER_GROUP;
      const next = matches.filter(row => (row.exact ? 'exact' : row.category ?? 'actions') === group)[count];
      setLimits(prev => ({ ...prev, [group]: count + RESULTS_PER_GROUP }));
      setChosen(next?.id ?? null);
      inputRef.current?.focus();
      return;
    }
    if (pendingAction.current !== null) clearTimeout(pendingAction.current);
    if (workspace && ran.current) return;
    onClose();
    if (workspace) {
      ran.current = true;
      cmd.action();
      return;
    }
    // Small delay to let dialog close animation start
    pendingAction.current = setTimeout(() => {
      pendingAction.current = null;
      cmd.action();
    }, 50);
  }, [onClose, workspace, limits, matches]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setUsingKeyboard(true);
        select(Math.max(0, Math.min(selectedIndex + 1, filtered.length - 1)));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setUsingKeyboard(true);
        select(Math.max(selectedIndex - 1, 0));
        break;
      case 'Enter':
        // Enter runs the selected command only from the search box. A command button reached with
        // Tab activates natively, so it runs the command it shows rather than the selected one.
        if (e.target !== inputRef.current) break;
        e.preventDefault();
        if (filtered[selectedIndex]) {
          executeCommand(filtered[selectedIndex]);
        }
        break;
      case 'Escape':
        e.preventDefault();
        onClose();
        break;
    }
  }, [filtered, selectedIndex, executeCommand, onClose, select]);

  // Only update selection on mouse move if the mouse actually moved (not just keyboard scroll)
  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    const { clientX, clientY } = e;
    if (lastMousePos.current.x === clientX && lastMousePos.current.y === clientY) return;
    lastMousePos.current = { x: clientX, y: clientY };
    setUsingKeyboard(false);
  }, []);

  // Group commands by category with flat index mapping
  const { groupedCommands, flatIndexMap } = useMemo(() => {
    const groups: Record<string, PaletteRow[]> = {};
    const indexMap = new Map<string, number>();
    let idx = 0;
    for (const cmd of filtered) {
      const cat = cmd.exact ? 'exact' : cmd.category || 'actions';
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(cmd);
      indexMap.set(cmd.id, idx++);
    }
    return { groupedCommands: groups, flatIndexMap: indexMap };
  }, [filtered]);

  const isSearching = Boolean(workspace && sources && (!sources.files || (workspace.showTasks && !sources.tasks)
    || workspace.memoriesLoading || history?.state === 'loading'));

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()} modal={false}>
      <DialogPortal>
        <div className="motion-fade-in fixed inset-0 z-50 bg-background/80" onClick={onClose} />
        <div className="palette-place">
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            tabIndex={-1}
            className="palette surface-float"
            onKeyDown={handleKeyDown}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="palette-head">
              <Input
                ref={inputRef}
                size={36}
                icon={Search}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimits({});
                  setChosen(null);
                  setSelectedIndex(0);
                }}
                autoComplete="off"
                aria-describedby={workspace && selectedIndex >= 0 ? 'palette-selected' : undefined}
                aria-label={workspace ? 'Search the workspace and commands' : 'Search commands'}
                placeholder={workspace ? `Search ${workspace.agent} or run a command` : 'Search commands'}
                end={<Keycap>Esc</Keycap>}
              />
              <p className="type-small" aria-live={workspace ? 'polite' : undefined}>
                {workspace && sources ? coverage(workspace, sources) : workspace
                  ? `Chats, messages in this one, files, memory${workspace.showTasks ? ', tasks' : ''} and commands.`
                  : 'Actions, views and settings.'}
              </p>
              {sources && history?.more && (
                <p className="type-small">
                  <WordButton
                    tone={history.state === 'error' ? 'failed' : 'info'}
                    disabled={history.state === 'loading'}
                    onClick={() => { history.read(); inputRef.current?.focus(); }}
                  >
                    {history.state === 'loading' ? 'Reading older messages' : history.state === 'error'
                      ? 'The older messages did not load. Try again' : 'Search one older page of this chat'}
                  </WordButton>
                </p>
              )}
            </div>

            <div ref={listRef} className="palette-list" onMouseMove={handleMouseMove}>
              {filtered.length === 0 ? (
                <div className="palette-none">
                  <p className="type-title">{isSearching ? 'Searching' : 'Nothing matches'}</p>
                  {!isSearching && <p className="type-small">Try a shorter word, such as settings or files.</p>}
                </div>
              ) : (
                Object.entries(groupedCommands).map(([category, cmds]) => (
                  <div key={category} role="group" aria-label={CATEGORY_LABELS[category] || category}>
                    <div className="menu-label type-small" aria-hidden="true">{CATEGORY_LABELS[category] || category}</div>
                    {cmds.map((cmd) => {
                      const idx = flatIndexMap.get(cmd.id) ?? -1;
                      const isSelected = idx === selectedIndex;
                      const Icon = (workspace && cmd.category && RESULT_ICONS[cmd.category]) || CommandIcon;
                      const isOpenNow = (cmd.category === 'sessions' || cmd.category === 'agents') && cmd.isActive === true;
                      return (
                        <button
                          key={cmd.id}
                          type="button"
                          id={workspace && isSelected ? 'palette-selected' : undefined}
                          data-selected={isSelected}
                          data-highlighted={isSelected ? '' : undefined}
                          onClick={() => executeCommand(cmd)}
                          onMouseEnter={() => { if (!workspace && !usingKeyboard) select(idx); }}
                          onMouseMove={workspace ? e => {
                            if (lastMousePos.current.x !== e.clientX || lastMousePos.current.y !== e.clientY) select(idx);
                          } : undefined}
                          aria-current={isOpenNow ? 'true' : undefined}
                          className="menu-item"
                        >
                          {cmd.icon || <Icon aria-hidden="true" />}
                          <span className="palette-words" title={cmd.detail}>
                            <span>{cmd.label}</span>
                            {cmd.detail && <small className="type-mono">{cmd.detail}</small>}
                          </span>
                          {isOpenNow && <span className="type-small shrink-0">open now</span>}
                          {cmd.shortcut && <Keycap>{cmd.shortcut}</Keycap>}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <div className="palette-foot type-small">
              <span><Keycap>↑</Keycap><Keycap>↓</Keycap>move</span>
              <span><Keycap>↵</Keycap>{workspace ? 'open' : 'run'}</span>
              <span><Keycap>Esc</Keycap>close</span>
            </div>
          </div>
        </div>
      </DialogPortal>
    </Dialog>
  );
}
