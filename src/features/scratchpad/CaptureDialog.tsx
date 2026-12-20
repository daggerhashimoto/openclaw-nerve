import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Loader2, Mic, Square, X } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Pane } from '@/components/ui/Pane';
import { useSettings } from '@/contexts/SettingsContext';
import { isVoiceCallActive, subscribeVoiceCallActive } from '@/features/voice-call/voiceCallActive';
import { useVoiceInput } from '@/features/voice/useVoiceInput';
import { useVoiceLanguage } from '@/features/voice/useVoiceLanguage';
import { clearSavedDraft, readDraft, subscribeDraftClear, writeDraft } from './drafts';
import { LengthNote } from './LengthNote';
import { useKeyboardCenter } from './useKeyboardCenter';
import { NoteField } from './NoteField';
import { notesStore } from './notesStore';
import { NOTE_TEXT_MAX } from './types';

interface CaptureDialogProps {
  agentName: string;
  suspended?: boolean;
  onClose: () => void;
  discardDictationRef: RefObject<(() => void) | null>;
  /**
   * Closes the box and opens the pad, which then has the focus and gives it back to `returnTo`.
   * Left out while the pad is open.
   */
  onShowNotes?: (returnTo: HTMLElement | null) => void;
}

/**
 * The box a thought goes into, over any view. What is typed is kept as a draft from the first
 * key, so closing the box or reloading the page loses nothing.
 */
export function CaptureDialog({ agentName, suspended = false, onClose, onShowNotes, discardDictationRef }: CaptureDialogProps) {
  const [text, setText] = useState(readDraft);
  const seededDraft = useRef(text);
  const textRef = useRef(text);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const keyboardCenter = useKeyboardCenter();
  const returnTo = useRef<HTMLElement | null>(null);

  const change = (next: string) => {
    textRef.current = next;
    setText(next);
    setFailed(false);
    writeDraft(next);
  };

  useEffect(() => {
    const clearIfSaved = (savedText: string) => {
      if (textRef.current !== savedText) return;
      textRef.current = '';
      setText('');
      setFailed(false);
    };
    if (seededDraft.current && readDraft() === '') clearIfSaved(seededDraft.current);
    return subscribeDraftClear(clearIfSaved);
  }, []);

  const { sttProvider, sttInputMode } = useSettings();
  const { language, phrasesVersion } = useVoiceLanguage();
  const voice = useVoiceInput(
    (heard) => {
      const typed = textRef.current;
      change(typed && !/\s$/.test(typed) ? `${typed} ${heard}` : typed + heard);
      fieldRef.current?.focus();
    },
    agentName, language, phrasesVersion, sttProvider === 'openai' ? 'local' : sttInputMode,
    undefined, undefined, false, true,
  );
  const callActive = useSyncExternalStore(subscribeVoiceCallActive, isVoiceCallActive, () => false);
  const recording = voice.voiceState === 'recording';
  const transcribing = voice.voiceState === 'transcribing';
  const dictating = recording || transcribing || voice.isStarting;

  const { discardRecording } = voice;
  // The shortcut lives outside the dialog. Give it the same guard as its own controls and Back.
  useLayoutEffect(() => {
    if (suspended && dictating) discardRecording();
    discardDictationRef.current = dictating && !suspended ? discardRecording : null;
    return () => { discardDictationRef.current = null; };
  }, [dictating, discardDictationRef, discardRecording, suspended]);

  useEffect(() => {
    if (suspended) return;
    // A menu or confirmation underneath may already own Escape at document capture.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Nothing underneath may act on it. While composing, the input method still needs the key.
      event.stopPropagation();
      if (event.isComposing) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [onClose, suspended]);

  // The voice hook also starts on the second left Shift release, even with its button disabled.
  useLayoutEffect(() => {
    if (!saving && !suspended) return;
    const blockDictation = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && event.location === 1) event.stopPropagation();
    };
    window.addEventListener('keyup', blockDictation, true);
    return () => window.removeEventListener('keyup', blockDictation, true);
  }, [saving, suspended]);

  const length = text.trim().length;
  const canSave = length > 0 && length <= NOTE_TEXT_MAX && !dictating && !saving;

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Release the focus trap and Back handler, but keep the draft even if storage is blocked.
  if (suspended) return null;

  const save = async () => {
    // The words are still being spoken: Enter ends them and puts them in the field to be read first.
    if (recording) voice.stopAndTranscribe();
    if (!canSave) return;
    setSaving(true);
    const kept = await notesStore.capture(text);
    if (kept) clearSavedDraft(text);
    if (!mounted.current) return;
    setSaving(false);
    if (kept) onClose();
    else setFailed(true);
  };

  const micLabel = callActive ? 'Dictation is paused during the call'
    : recording ? 'Stop dictating'
    : transcribing ? 'Transcribing'
    : 'Dictate';
  const error = failed ? 'Could not save this note. Your text is still here, so try again in a moment.' : voice.error;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        // On a touch screen, upright or on its side, the box sits in the middle of what the keyboard
        // leaves visible. With a mouse and room for it, it opens at the command palette's height
        // (keep the media query in step with useKeyboardCenter).
        style={keyboardCenter}
        className="flex flex-col scratchpad-scroll gap-0 rounded-[4px] p-0 top-[var(--note-center,calc(50%_+_(env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))_/_2))] max-h-[calc(var(--note-room,100dvh)-2rem-env(safe-area-inset-top,0px)-var(--note-bottom-inset,env(safe-area-inset-bottom,0px)))] sm:max-w-[36rem] [@media(min-width:640px)_and_(pointer:fine)]:top-[max(4rem,15vh)] [@media(min-width:640px)_and_(pointer:fine)]:max-h-[calc(100dvh-max(4rem,15vh)-1rem-env(safe-area-inset-bottom,0px))] [@media(min-width:640px)_and_(pointer:fine)]:translate-y-0"
        onOpenAutoFocus={(event) => {
          // Earlier than this, focus can still be in the command palette that opened the box.
          const active = document.activeElement;
          if (active instanceof HTMLElement && active !== document.body && !active.closest('[role="dialog"][aria-label="Command palette"]')) {
            returnTo.current = active;
          }
          event.preventDefault();
          const field = fieldRef.current;
          field?.focus();
          field?.setSelectionRange(field.value.length, field.value.length);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement === document.body) returnTo.current?.focus();
        }}
        onInteractOutside={(event) => {
          // A stray tap must not throw away what is being said.
          if (dictating) event.preventDefault();
        }}
      >
        <NoteField
          ref={fieldRef}
          value={text}
          onChange={change}
          onEnter={() => void save()}
          readOnly={saving}
          label="Note"
          placeholder="Write a note"
          className="flex min-h-0 flex-auto flex-col"
          // Shrink cleanly inside the flex dialog on short keyboard viewports so Save never scrolls off.
          textClassName="max-h-[40dvh] min-h-[clamp(0px,calc(var(--note-room,100dvh)-11rem),4.8rem)] text-[1rem] leading-normal"
          header={(
            <div className="flex min-h-[var(--row-unit)] shrink-0 items-center gap-2 pl-3 pr-1 pt-1 max-sm:min-h-[44px]">
              <Pane state="off" size="sm" className="nerve-window-pane" />
              <DialogTitle className="text-[0.867rem] font-semibold leading-normal">New note</DialogTitle>
              {onShowNotes && (
                <button
                  type="button"
                  onClick={() => {
                    onShowNotes(returnTo.current);
                    if (!dictating) returnTo.current = null;
                  }}
                  className="scratchpad-text-action ml-auto"
                >
                  All notes
                </button>
              )}
              <button type="button" onClick={onClose} aria-label="Close" className={`shell-icon-button ${onShowNotes ? '' : 'ml-auto'}`}>
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          )}
        >
          {recording && voice.interimTranscript && (
            <p className="max-h-[6rem] overflow-y-auto scratchpad-scroll px-3 pb-2 text-[0.867rem] text-muted-foreground">{voice.interimTranscript}</p>
          )}
          {error && <p role="alert" className="shrink-0 px-3 pb-2 text-[0.8rem] text-destructive">{error}</p>}
          <LengthNote length={length} />
          <div className="flex shrink-0 items-center gap-2 px-1 pb-1">
            <button
              type="button"
              // The caret stays in the note, where Enter ends the recording.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget) fieldRef.current?.focus();
                if (recording) voice.stopAndTranscribe();
                else if (!saving) void voice.startRecording();
              }}
              disabled={saving || callActive || transcribing || voice.isStarting}
              aria-label={micLabel}
              aria-pressed={recording}
              title={micLabel}
              data-active={recording ? 'true' : undefined}
              className={`shell-icon-button shrink-0 disabled:cursor-not-allowed disabled:opacity-60 ${recording ? 'text-operator-text' : ''}`}
            >
              {transcribing || voice.isStarting ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                : recording ? <Square size={14} fill="currentColor" aria-hidden="true" />
                : <Mic size={16} aria-hidden="true" />}
            </button>
            <span role="status" className="min-w-0 truncate text-[0.8rem] text-muted-foreground">
              {recording ? 'Recording. Enter puts the words in the note.' : transcribing ? 'Transcribing' : ''}
            </span>
            {!dictating && (
              <span className="ml-auto hidden shrink-0 items-center gap-2.5 text-[0.8rem] text-muted-foreground sm:inline-flex [@media(pointer:coarse)]:hidden">
                <span className="inline-flex items-center gap-1"><kbd className="cockpit-kbd">⇧ Enter</kbd> new line</span>
                <span className="inline-flex items-center gap-1"><kbd className="cockpit-kbd">Esc</kbd> close</span>
              </span>
            )}
            <button
              type="button"
              onClick={() => void save()}
              disabled={!canSave}
              className={`send-btn inline-flex min-h-8 shrink-0 items-center rounded-[3px] bg-primary px-3.5 text-[0.867rem] font-semibold text-primary-foreground transition-[filter] duration-[120ms] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:brightness-100 max-sm:min-h-[44px] ${dictating ? 'ml-auto' : 'max-sm:ml-auto [@media(pointer:coarse)]:ml-auto'}`}
            >
              Save
            </button>
          </div>
        </NoteField>
      </DialogContent>
    </Dialog>
  );
}
