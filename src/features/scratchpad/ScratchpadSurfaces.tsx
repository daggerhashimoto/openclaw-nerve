import { lazy, Suspense, useState, type ComponentProps } from 'react';
import { NotebookPen } from 'lucide-react';
import { PanelErrorBoundary } from '@/components/PanelErrorBoundary';
import { CaptureDialog } from './CaptureDialog';
import type { NoteChatActionsProps } from './NoteChatActions';
import { saveNotice, useNotes } from './notesStore';
import { ToolButton } from '@/components/ui/ToolButton';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import type { Scratchpad } from './useScratchpad';
import './scratchpad.css';

// React caches rejected imports on the lazy component. A boundary retry remounts
// this wrapper, so it gets a fresh loader without changing it on ordinary renders.
function LazyPad(props: ComponentProps<typeof import('./Pad').default>) {
  const [Pad] = useState(() => lazy(() => import('./Pad')));
  return <Suspense fallback={null}><Pad {...props} /></Suspense>;
}

/** The top bar's way in: the pad on a desktop, straight to a new note on a phone. */
export function ScratchpadButton({ scratchpad }: { scratchpad: Scratchpad }) {
  const { phone, padOpen, openCapture, togglePad } = scratchpad;
  const label = phone ? 'New note' : 'Notes';
  return (
    <ToolButton
      icon={NotebookPen}
      label={label}
      title={phone ? label : 'Notes (⌘J writes a new one)'}
      word={phone ? undefined : <span className="top-bar-word">Notes</span>}
      className={phone ? undefined : 'top-bar-worded'}
      onClick={phone ? openCapture : togglePad}
      aria-expanded={phone ? undefined : padOpen}
    />
  );
}

/**
 * The open pad. Place it last in the main row, outside every view, so it stays open across them.
 * It stands beside the room where there is width for both and floats over its right end where
 * there is not. `columns` is what stands beside the chat already, in design pixels, and 0 in a view
 * without columns: the chat keeps its least width.
 */
export function ScratchpadPad({ scratchpad, columns, recipients, onStageNote }: { scratchpad: Scratchpad; columns: number } & NoteChatActionsProps) {
  const { phone, padOpen, closePad, openCapture, returnFocusRef } = scratchpad;
  const beside = useMediaQuery(`(min-width: ${columns > 0 ? Math.max(1600, columns + 480 + 360) : 1200}px)`);
  if (!padOpen) return null;
  return (
    <PanelErrorBoundary name="Notes">
      <LazyPad
        placement={phone ? 'screen' : beside ? 'beside' : 'over'}
        suspended={phone && scratchpad.callHasPriority}
        callActive={scratchpad.callHasPriority}
        onClose={closePad}
        onNewNote={openCapture}
        recipients={recipients}
        onStageNote={onStageNote && (async (id, key) => {
          const staged = await onStageNote(id, key);
          if (staged) closePad();
          return staged;
        })}
        returnFocusRef={returnFocusRef}
      />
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
          suspended={scratchpad.callHasPriority}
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
  const message = saveNotice(useNotes());
  return (
    <div role="status" className="frame-message-place">
      {message && <p className="frame-message surface-float type-text motion-fade-in text-heading">{message}</p>}
    </div>
  );
}
