import { lazy, Suspense } from 'react';
import { NotebookPen } from 'lucide-react';
import { PanelErrorBoundary } from '@/components/PanelErrorBoundary';
import { CaptureDialog } from './CaptureDialog';
import { useNotes } from './notesStore';
import { useMediaQuery } from './useMediaQuery';
import type { Scratchpad } from './useScratchpad';
import './scratchpad.css';

const Pad = lazy(() => import('./Pad'));

/** The top bar's way in: the pad on a desktop, straight to a new note on a phone. */
export function ScratchpadButton({ scratchpad }: { scratchpad: Scratchpad }) {
  const { phone, padOpen, openCapture, togglePad } = scratchpad;
  const label = phone ? 'New note' : 'Notes';
  return (
    <button
      type="button"
      onClick={phone ? openCapture : togglePad}
      title={phone ? label : 'Notes (⌘J writes a new one)'}
      aria-label={label}
      aria-expanded={phone ? undefined : padOpen}
      data-active={!phone && padOpen}
      className="shell-icon-button shrink-0 px-0 lg:px-2.5"
    >
      <NotebookPen size={phone ? 16 : 14} aria-hidden="true" className="lg:hidden" />
      <span className="hidden text-[0.867rem] font-normal text-muted-foreground lg:inline">Notes</span>
    </button>
  );
}

/**
 * The open pad. Place it last in the main row, outside every view, so it stays open across them.
 * It stands beside the room where there is width for both and floats over its right end where
 * there is not. Chat already shares its width with two columns, so it needs a wider window.
 */
export function ScratchpadPad({ scratchpad, inChat }: { scratchpad: Scratchpad; inChat: boolean }) {
  const { phone, padOpen, closePad, openCapture, returnFocusRef } = scratchpad;
  const beside = useMediaQuery(inChat ? '(min-width: 1600px)' : '(min-width: 1200px)');
  if (!padOpen) return null;
  return (
    <PanelErrorBoundary name="Notes">
      <Suspense fallback={null}>
        <Pad placement={phone ? 'screen' : beside ? 'beside' : 'over'} onClose={closePad} onNewNote={openCapture} returnFocusRef={returnFocusRef} />
      </Suspense>
    </PanelErrorBoundary>
  );
}

/** The box for a new note, and the quiet word that it was kept. */
export function ScratchpadCapture({ scratchpad, agentName }: { scratchpad: Scratchpad; agentName: string }) {
  return (
    <>
      {scratchpad.captureOpen && (
        <CaptureDialog
          agentName={agentName}
          onClose={scratchpad.closeCapture}
          discardDictationRef={scratchpad.discardDictationRef}
          onShowNotes={scratchpad.padOpen ? undefined : scratchpad.openPad}
        />
      )}
      <SavedNotice />
    </>
  );
}

function SavedNotice() {
  const { savedId, outbox } = useNotes();
  const waiting = outbox.some((note) => note.id === savedId && note.waiting);
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+var(--topbar-height,2.933rem)+3rem)] z-50 flex justify-center px-2">
      {savedId && (
        <p className="animate-in fade-in-0 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground duration-[120ms] nerve-menu-shadow">
          {waiting ? 'Saved on this device. Waiting to sync.' : 'Note saved'}
        </p>
      )}
    </div>
  );
}
