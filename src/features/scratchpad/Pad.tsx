import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useBackHandler } from '@/hooks/useBackHandler';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { NoteRow } from './NoteRow';
import { notesStore, useNotes } from './notesStore';
import { padRows } from './padRows';

interface PadProps {
  /** The whole screen on a phone; beside the room, or over its right end, on anything wider. */
  placement: 'screen' | 'beside' | 'over';
  suspended: boolean;
  /** A call is ringing or open: Escape and Back belong to it, also while the dock stays. */
  callActive?: boolean;
  onClose: () => void;
  onNewNote: () => void;
  /** Where focus goes when the pad closes. */
  returnFocusRef: RefObject<HTMLElement | null>;
}

/** Note what has focus as the pad opens, unless it came through the note box and focus is nowhere. */
function rememberFocus(
  returnFocusRef: RefObject<HTMLElement | null>,
  panel: HTMLElement | null,
  active: EventTarget | null = document.activeElement,
) {
  // A restored editor can take focus before the pad's opening effect runs.
  if (!(active instanceof HTMLElement) || active === document.body || panel?.contains(active)) return;
  if (active.closest('[role="dialog"][aria-label="Command palette"]')) return;
  returnFocusRef.current = active;
}

// A call or a newly opened view may have already taken focus.
function restoreFocus(returnFocusRef: RefObject<HTMLElement | null>) {
  if (document.activeElement === document.body) returnFocusRef.current?.focus();
}

export default function Pad(props: PadProps) {
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState('');
  if (props.suspended) return null;
  const View = props.placement === 'screen' ? PadScreen : PadDock;
  return <View {...props} filters={{ archived, setArchived, query, setQuery }} />;
}

interface PadViewProps extends PadProps {
  filters: {
    archived: boolean;
    setArchived: (value: boolean) => void;
    query: string;
    setQuery: (value: string) => void;
  };
}

function PadScreen({ onClose, onNewNote, returnFocusRef, filters }: PadViewProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        ref={panelRef}
        aria-describedby={undefined}
        showCloseButton={false}
        className="scratchpad-screen"
        onOpenAutoFocus={(event) => {
          rememberFocus(returnFocusRef, panelRef.current);
          // Not the search field: that would open the keyboard over the notes.
          event.preventDefault();
          panelRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus(returnFocusRef);
        }}
      >
        <PadContents filters={filters} onClose={onClose} onNewNote={onNewNote} title={<DialogTitle className="text-[0.867rem] font-semibold leading-normal">Notes</DialogTitle>} />
      </DialogContent>
    </Dialog>
  );
}

function PadDock({ placement, callActive = false, onClose, onNewNote, returnFocusRef, filters }: PadViewProps) {
  const panelRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useBackHandler(!callActive, onClose);

  useEffect(() => {
    rememberFocus(returnFocusRef, panelRef.current);
    // Avoid popping the soft keyboard over notes on landscape phones and touch-only tablets.
    const finePointer = typeof window.matchMedia === 'function'
      ? (window.matchMedia('(pointer: fine)')?.matches ?? true)
      : true;
    (finePointer ? searchRef.current : panelRef.current)?.focus();
    return () => restoreFocus(returnFocusRef);
  }, [returnFocusRef]);

  // Escape is the pad's while focus is in it or nowhere. In the composer it still stops a reply.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (callActive || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (isModalDialogOpen()) return;
      const target = event.target as Node | null;
      if (target !== document.body && !panelRef.current?.contains(target)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [callActive, onClose]);

  return (
    <div className="scratchpad-dock" data-placement={placement}>
      <aside
        ref={panelRef}
        aria-label="Notes"
        tabIndex={-1}
        className={`scratchpad-panel ${placement === 'over' ? 'nerve-drawer' : ''}`}
        onFocus={(event) => {
          // Coming from the room again: that is the place to return to now.
          rememberFocus(returnFocusRef, event.currentTarget, event.relatedTarget);
        }}
      >
        <PadContents filters={filters} onClose={onClose} onNewNote={onNewNote} searchRef={searchRef} title={<h2 className="panel-label">Notes</h2>} />
      </aside>
    </div>
  );
}

interface PadContentsProps {
  filters: PadViewProps['filters'];
  title: ReactNode;
  onClose: () => void;
  onNewNote: () => void;
  searchRef?: RefObject<HTMLInputElement | null>;
}

function PadContents({ title, onClose, onNewNote, searchRef, filters }: PadContentsProps) {
  const state = useNotes();
  const { archived, setArchived, query, setQuery } = filters;
  const rows = padRows(state, archived, query);
  useEffect(() => notesStore.load(), []);

  // A row that leaves the list takes its focused button with it. Give focus to the row now in its place.
  const listRef = useRef<HTMLUListElement>(null);
  const focused = useRef<{ element: Element; row: number } | null>(null);
  useLayoutEffect(() => {
    if (!focused.current || focused.current.element.isConnected) return;
    const items = listRef.current?.querySelectorAll<HTMLElement>('[data-note-row]') ?? [];
    const next = items[Math.min(focused.current.row, items.length - 1)];
    focused.current = null;
    if (document.activeElement !== document.body) return;
    const target = next?.querySelector<HTMLElement>('textarea, button') ?? listRef.current;
    target?.focus();
  });

  return (
    <>
      <div className="panel-header max-sm:min-h-[2.933rem]">
        {title}
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className="shell-icon-button" onClick={onNewNote} aria-label="New note" title="New note (⌘J)">
            <Plus size={16} aria-hidden="true" />
          </button>
          <button type="button" className="shell-icon-button" onClick={onClose} aria-label="Close notes" title="Close notes">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={archived ? 'Search archived notes' : 'Search notes'}
            placeholder="Search"
            autoComplete="off"
            className="cockpit-input h-[2.133rem] w-full pl-8 max-sm:h-[44px]"
          />
        </div>
        <div role="group" aria-label="Which notes" className="seg-track shrink-0">
          <button type="button" className="shell-chip" aria-pressed={!archived} data-active={!archived} onClick={() => setArchived(false)}>Current</button>
          <button type="button" className="shell-chip" aria-pressed={archived} data-active={archived} onClick={() => setArchived(true)}>Archived</button>
        </div>
      </div>

      <ul
        ref={listRef}
        tabIndex={-1}
        aria-label={archived ? 'Archived notes' : 'Current notes'}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain scratchpad-scroll outline-none"
        onFocus={(event) => {
          const items = [...event.currentTarget.querySelectorAll('[data-note-row]')];
          const row = items.findIndex((item) => item.contains(event.target));
          focused.current = row < 0 ? null : { element: event.target, row };
        }}
        onBlur={() => { focused.current = null; }}
      >
        {rows.map((row) => (
          <NoteRow key={row.id} row={row} edit={state.edits[row.id]} busy={Boolean(state.busy[row.id])} problem={state.problems[row.id]} />
        ))}
        <PadMessage state={state.status} empty={rows.length === 0} archived={archived} searching={query.trim() !== ''} />
      </ul>
    </>
  );
}

function PadMessage({ state, empty, archived, searching }: {
  state: ReturnType<typeof useNotes>['status'];
  empty: boolean;
  archived: boolean;
  searching: boolean;
}) {
  if (state === 'unreadable' || state === 'failed') {
    return (
      <li role="alert" className="px-3 py-3 text-[0.867rem] text-foreground">
        <p>{state === 'unreadable' ? 'Nerve cannot read the notes file on the server.' : 'Could not load your notes.'}</p>
        <p className="text-muted-foreground">
          {state === 'unreadable'
            ? 'It was left as it is. New notes stay on this device until it is repaired.'
            : 'New notes are kept on this device until Nerve answers.'}
        </p>
        <button type="button" className="scratchpad-text-action" onClick={() => notesStore.load()}>Try again</button>
      </li>
    );
  }
  if (!empty) return null;
  if (state !== 'ready') return <li className="px-3 py-3 text-[0.867rem] text-muted-foreground">Loading notes</li>;
  return (
    <li className="px-3 py-3 text-[0.867rem] text-foreground">
      {searching ? 'No notes match.' : archived ? 'Nothing archived.' : 'No notes yet.'}
      {!searching && !archived && (
        <p className="text-muted-foreground max-sm:hidden">
          Press <kbd className="cockpit-kbd">⌘J</kbd> anywhere to write one down.
        </p>
      )}
    </li>
  );
}
