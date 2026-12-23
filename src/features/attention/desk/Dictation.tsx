import { useEffect, useSyncExternalStore } from 'react';
import { Mic, Square, X } from 'lucide-react';
import { ToolButton } from '@/components/ui/ToolButton';
import { useSettings } from '@/contexts/SettingsContext';
import { useVoiceInput } from '@/features/voice/useVoiceInput';
import { useVoiceLanguage } from '@/features/voice/useVoiceLanguage';
import { isVoiceCallActive, subscribeVoiceCallActive } from '@/features/voice-call/voiceCallActive';

interface DictationProps {
  /** Spoken words land in the box, to be checked before they go out. */
  onText: (text: string) => void;
  onError: (error: string | null) => void;
  agentName: string;
  /** The chat it is for: words spoken for one agent never land with another. */
  room: string;
  disabled?: boolean;
}

/** The microphone of the box. While the Desk is on screen it has the voice keys, so the chat behind it hears nothing. */
export function Dictation({ onText, onError, agentName, room, disabled }: DictationProps) {
  const { sttProvider, sttInputMode } = useSettings();
  const { language, phrasesVersion } = useVoiceLanguage();
  const voice = useVoiceInput(onText, agentName, language, phrasesVersion, sttProvider === 'openai' ? 'local' : sttInputMode, room, undefined, false, true);
  const { voiceState, isStarting, startRecording, stopAndTranscribe, discardRecording, error } = voice;
  const calling = useSyncExternalStore(subscribeVoiceCallActive, isVoiceCallActive, () => false);
  useEffect(() => { onError(error); }, [error, onError]);
  const recording = voiceState === 'recording';
  const transcribing = voiceState === 'transcribing';
  return (
    <>
      {recording && <ToolButton icon={X} label="Discard what was said" onClick={discardRecording} />}
      <ToolButton
        icon={recording ? Square : Mic}
        label={calling ? 'The microphone is in use by a call' : transcribing ? 'Transcribing' : recording ? 'Stop dictating' : 'Dictate'}
        aria-busy={isStarting || transcribing || undefined}
        pressed={recording || undefined}
        className={recording ? 'text-operator-text' : undefined}
        disabled={disabled || isStarting || transcribing || calling}
        onClick={() => { if (recording) stopAndTranscribe(); else void startRecording(); }}
      />
    </>
  );
}
