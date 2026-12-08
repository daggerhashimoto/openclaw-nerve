import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { useBackHandler } from '@/hooks/useBackHandler';
import { Command as CommandIcon, Search } from 'lucide-react';
import { Dialog, DialogPortal } from '@/components/ui/dialog';
import { filterCommands } from './commands';
import type { Command } from './types';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: Command[];
}

const CATEGORY_LABELS: Record<string, string> = {
  sessions: 'Sessions',
  actions: 'Actions',
  navigation: 'Navigation',
  kanban: 'Tasks',
  settings: 'Settings',
  appearance: 'Appearance',
  voice: 'Voice',
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])';
const MODAL_DIALOG_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [role="dialog"][data-slot="dialog-content"]';
const INCOMING_CALL_SHEET_SELECTOR = '[data-testid="incoming-call-sheet"]';

function getEnabledFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((el) => !el.matches(':disabled'));
}

/** Cmd+K command palette overlay with fuzzy search. */
export function CommandPalette({ open, onClose, commands }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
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

  const filtered = useMemo(() => filterCommands(commands, query), [commands, query]);
  const pendingAction = useRef<ReturnType<typeof setTimeout> | null>(null);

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

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on open transition
    setQuery('');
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
      selected.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  const executeCommand = useCallback((cmd: Command) => {
    if (pendingAction.current !== null) clearTimeout(pendingAction.current);
    onClose();
    // Small delay to let dialog close animation start
    pendingAction.current = setTimeout(() => {
      pendingAction.current = null;
      cmd.action();
    }, 50);
  }, [onClose]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setUsingKeyboard(true);
        setSelectedIndex(i => Math.max(0, Math.min(i + 1, filtered.length - 1)));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setUsingKeyboard(true);
        setSelectedIndex(i => Math.max(i - 1, 0));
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
  }, [filtered, selectedIndex, executeCommand, onClose]);

  // Only update selection on mouse move if the mouse actually moved (not just keyboard scroll)
  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    const { clientX, clientY } = e;
    if (lastMousePos.current.x === clientX && lastMousePos.current.y === clientY) return;
    lastMousePos.current = { x: clientX, y: clientY };
    setUsingKeyboard(false);
  }, []);

  // Group commands by category with flat index mapping
  const { groupedCommands, flatIndexMap } = useMemo(() => {
    const groups: Record<string, Command[]> = {};
    const indexMap = new Map<string, number>();
    let idx = 0;
    for (const cmd of filtered) {
      const cat = cmd.category || 'actions';
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(cmd);
      indexMap.set(cmd.id, idx++);
    }
    return { groupedCommands: groups, flatIndexMap: indexMap };
  }, [filtered]);

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()} modal={false}>
      <DialogPortal>
        <div className="nerve-scrim fixed inset-0 z-50 bg-black/38 backdrop-blur-sm" onClick={onClose} />
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-safe pt-[max(4rem,calc(env(safe-area-inset-top,0px)+15vh))] pb-safe pointer-events-none">
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            tabIndex={-1}
            className="cockpit-command-shell pointer-events-auto w-full max-w-[38rem] outline-none animate-in fade-in-0 zoom-in-95 duration-150"
            onKeyDown={handleKeyDown}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Search input */}
            <div className="border-b border-border/60 bg-secondary/42 px-4 py-4">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="cockpit-kicker">
                    <CommandIcon size={14} className="text-primary" />
                    Command Palette
                  </div>
                  <p className="text-sm text-muted-foreground">Jump to actions, views, and cockpit toggles.</p>
                </div>
                <kbd className="cockpit-kbd hidden sm:inline-flex">esc</kbd>
              </div>
              <div className="flex items-center gap-3 rounded-[4px] border border-border bg-card pr-2 transition-colors duration-[120ms] hover:bg-raised">
                <Search size={16} className="ml-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setSelectedIndex(0);
                  }}
                  placeholder="Search actions, panels, and settings"
                  className="h-12 flex-1 bg-transparent text-[1rem] text-foreground outline-none placeholder:text-muted-foreground"
                />
                <span className="hidden text-[0.733rem] text-muted-foreground sm:inline">Enter to run</span>
              </div>
            </div>

            {/* Command list */}
            <div ref={listRef} className="max-h-[min(360px,50dvh)] overflow-y-auto overscroll-contain py-2" onMouseMove={handleMouseMove}>
              {filtered.length === 0 ? (
                <div className="px-6 py-10 text-center">
                  <div className="cockpit-badge mx-auto w-fit" data-tone="primary">
                    <Search size={12} />
                    No matching command
                  </div>
                  <p className="mt-3 text-sm text-muted-foreground">
                    Try a broader term like <span className="cockpit-code">settings</span> or <span className="cockpit-code">workspace</span>.
                  </p>
                </div>
              ) : (
                Object.entries(groupedCommands).map(([category, cmds]) => (
                  <div key={category}>
                    <div className="cockpit-command-section">
                      {CATEGORY_LABELS[category] || category}
                    </div>
                    {cmds.map((cmd) => {
                      const idx = flatIndexMap.get(cmd.id) ?? -1;
                      const isSelected = idx === selectedIndex;
                      const showActiveAffordance = cmd.category === 'sessions' && cmd.isActive === true;
                      return (
                        <button
                          key={cmd.id}
                          data-selected={isSelected}
                          onClick={() => executeCommand(cmd)}
                          onMouseEnter={() => { if (!usingKeyboard) setSelectedIndex(idx); }}
                          data-active={isSelected}
                          aria-current={showActiveAffordance ? 'true' : undefined}
                          className="cockpit-command-item"
                        >
                          {cmd.icon || <CommandIcon size={15} className="text-muted-foreground" />}
                          <span className="flex-1 text-[0.933rem] font-medium text-foreground">{cmd.label}</span>
                          {showActiveAffordance && (
                            <span className="cockpit-badge" data-tone="primary">current</span>
                          )}
                          {cmd.shortcut && (
                            <kbd className="cockpit-kbd">
                              {cmd.shortcut}
                            </kbd>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {/* Footer hint */}
            <div className="flex items-center gap-4 border-t border-border/60 bg-background/45 px-4 py-3 text-[0.733rem] text-muted-foreground">
              <span className="flex items-center gap-1">
                <kbd className="cockpit-kbd">↑↓</kbd> navigate
              </span>
              <span className="flex items-center gap-1">
                <kbd className="cockpit-kbd">↵</kbd> run
              </span>
              <span className="flex items-center gap-1">
                <kbd className="cockpit-kbd">esc</kbd> close
              </span>
            </div>
          </div>
        </div>
      </DialogPortal>
    </Dialog>
  );
}
