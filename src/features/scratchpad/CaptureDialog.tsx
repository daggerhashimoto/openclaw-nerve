import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Loader2, Mic, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Keycap } from '@/components/ui/Keycap';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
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
  const error = failed ? 'The note was not saved. Your text is still here, so try again in a moment.' : voice.error;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        // On a touch screen, upright or on its side, the box sits in the middle of what the keyboard
        // leaves visible. With a mouse and room for it, it opens at the command palette's height
        // (keep the media query in step with useKeyboardCenter).
        style={keyboardCenter}
        className="note-window flex flex-col gap-0 p-0 top-[var(--note-center,calc(50%_+_(env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))_/_2))] max-h-[calc(var(--note-room,100dvh)-2rem-env(safe-area-inset-top,0px)-var(--note-bottom-inset,env(safe-area-inset-bottom,0px)))] sm:max-w-[36rem] [@media(min-width:640px)_and_(pointer:fine)]:top-[max(4rem,15vh)] [@media(min-width:640px)_and_(pointer:fine)]:max-h-[calc(100dvh-max(4rem,15vh)-1rem-env(safe-area-inset-bottom,0px))] [@media(min-width:640px)_and_(pointer:fine)]:translate-y-0"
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
          bare
          className="min-h-0 flex-auto"
          // Shrink cleanly inside the flex dialog on short keyboard viewports so Save never scrolls off.
          textClassName="max-h-[40dvh] min-h-[clamp(0px,calc(var(--note-room,100dvh)-11rem),5.2rem)]"
          header={(
            <div className="note-head">
              <DialogTitle className="type-card whitespace-nowrap">New note</DialogTitle>
              {onShowNotes && (
                <WordButton
                  className="type-small ml-auto whitespace-nowrap"
                  onClick={() => {
                    onShowNotes(returnTo.current);
                    if (!dictating) returnTo.current = null;
                  }}
                >
                  All notes
                </WordButton>
              )}
              <ToolButton icon={X} label="Close" className={onShowNotes ? undefined : 'ml-auto'} onClick={onClose} />
            </div>
          )}
        >
          {recording && voice.interimTranscript && (
            <p className="type-small max-h-[6rem] overflow-y-auto px-(--note-side) pb-[0.5333rem] [scrollbar-gutter:auto]!">{voice.interimTranscript}</p>
          )}
          {error && <p role="alert" className="type-small shrink-0 px-(--note-side) pb-[0.5333rem] text-red-text">{error}</p>}
          <LengthNote length={length} />
          <div className="note-foot shrink-0">
            <ToolButton
              icon={recording ? Square : transcribing || voice.isStarting ? Loader2 : Mic}
              label={micLabel}
              // The caret stays in the note, where Enter ends the recording.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget) fieldRef.current?.focus();
                if (recording) voice.stopAndTranscribe();
                else if (!saving) void voice.startRecording();
              }}
              disabled={saving || callActive || transcribing || voice.isStarting}
              pressed={recording}
              className={recording ? 'text-live-text [&>svg]:fill-current' : transcribing || voice.isStarting ? '[&>svg]:animate-spin' : undefined}
            />
            <span role="status" className="type-small min-w-0 truncate">
              {recording ? 'Recording. Enter puts the words in the note.' : transcribing ? 'Writing down what you said' : ''}
            </span>
            {!dictating && (
              <span className="type-small ml-auto hidden shrink-0 items-center gap-[0.8rem] sm:inline-flex [@media(pointer:coarse)]:hidden">
                <span className="inline-flex items-center gap-[0.3333rem]"><Keycap>⇧↵</Keycap>new line</span>
                <span className="inline-flex items-center gap-[0.3333rem]"><Keycap>Esc</Keycap>close</span>
              </span>
            )}
            <Button
              variant="main"
              size="row"
              keycap="↵"
              busy={saving}
              disabled={!saving && !canSave}
              onClick={() => void save()}
              className={dictating ? 'ml-auto' : 'max-sm:ml-auto [@media(pointer:coarse)]:ml-auto'}
            >
              Save
            </Button>
          </div>
        </NoteField>
      </DialogContent>
    </Dialog>
  );
}
