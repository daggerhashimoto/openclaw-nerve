import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useSettings } from '@/contexts/SettingsContext';
import { useCoarsePointer } from '@/features/voice/useCoarsePointer';
import { useVoiceInput } from '@/features/voice/useVoiceInput';
import { useVoiceLanguage } from '@/features/voice/useVoiceLanguage';
import { isVoiceCallActive, subscribeVoiceCallActive } from '@/features/voice-call/voiceCallActive';
import type { composerDraftFor } from '../composerDrafts';
import type { SendResult } from '../types';
import { sendFailureText, withReply, type FieldQuestion, type SendMessage } from './field';

type Draft = ReturnType<typeof composerDraftFor>;

interface VoiceDraftInput {
  draft: Draft;
  /** One stay in a chat. Coming back to the same chat is another one. */
  visit: object;
  room: string;
  question?: FieldQuestion;
  onSend: SendMessage;
  agentName: string;
}

/**
 * Speech for the message box. A spoken message goes out by itself, with the reply it was meant for,
 * and leaves the written draft alone. A spoken answer lands in the question to be checked. What cannot go where it was meant for is kept.
 */
export function useVoiceDraft({ draft, visit, room, question, onSend, agentName }: VoiceDraftInput) {
  const { liveTranscriptionPreview, sttInputMode, sttProvider } = useSettings();
  const { language, phrasesVersion } = useVoiceLanguage();
  const touch = useCoarsePointer();
  const latest = useRef({ visit, question, onSend });
  useLayoutEffect(() => { latest.current = { visit, question, onSend }; });

  // The recorder captures this visit before requesting permission. Recover speech here if the
  // operator changes rooms, even when they come back to this room before transcription finishes.
  const voice = useVoiceInput((text) => {
    if (draft.disposed) return;
    const hold = (reason: string | null, sent?: Extract<SendResult, { ok: false }>, context?: ReturnType<Draft['read']>['reply']) => {
      if (draft.disposed) return;
      const prior = draft.read();
      // A late answer never joins text intended for a different prompt.
      const previous = question && prior.recordings?.get(question.id);
      if (question && (question.secret || previous || (prior.text.trim() && prior.answering !== question.id))) {
        draft.setRecording(question.id, {
          text: previous?.text ? previous.text + ' ' + text : text,
          secret: Boolean(previous?.secret || question.secret),
        });
        return;
      }
      draft.update({
        text: [prior.text.trim() ? prior.text : '', text].filter(Boolean).join('\n\n'),
        answering: prior.answering ?? question?.id,
        attachmentError: reason,
        // The reply left with the message: what comes back brings it along
        ...(context ? { reply: context } : {}),
        ...(sent?.unconfirmed ? { unknown: { sendKey: sent.sendKey ?? '', text, reply: context, sentIds: new Set<string>(), voice: true } } : {}),
      });
    };
    const active = latest.current.question;
    const pending = draft.read().unknown;
    if (latest.current.visit !== visit || active?.id !== question?.id || pending || draft.read().sending) {
      hold('Voice draft saved here. Review it before sending.');
      return;
    }
    if (active) {
      if (active.busy || !active.take(text)) hold('The question is busy or closed. Your voice draft is here.');
      return;
    }
    const context = draft.read().reply;
    draft.update({ sending: true, reply: undefined, outgoing: { text, reply: context, hadFiles: false } });
    void (async () => {
      try {
        const sent = await latest.current.onSend('[voice] ' + withReply(text, context));
        if (sent && sent.ok === false) hold(sent.unconfirmed ? null : sendFailureText(sent), sent, context);
      } catch {
        hold('Could not send your voice message. Your words are saved here.', undefined, context);
      } finally {
        draft.update({ sending: false, outgoing: undefined });
      }
    })();
  }, agentName, language, phrasesVersion, sttProvider === 'openai' ? 'local' : sttInputMode, room, draft.retain, question?.secret);

  const { voiceState, isStarting, interimTranscript, startRecording, stopAndTranscribe } = voice;
  const callActive = useSyncExternalStore(subscribeVoiceCallActive, isVoiceCallActive, () => false);
  // While voice records, the draft is locked: read-only, and neither Enter nor Send
  // can send it. Transcribing leaves it free: the voice message goes out on its own
  // and never touches the draft, and a stalled transcription must not hold it.
  const recording = voiceState === 'recording';
  const press = useCallback(() => {
    if (isStarting || callActive) return;
    if (voiceState === 'recording') stopAndTranscribe();
    else if (voiceState === 'idle' || voiceState === 'listening') void startRecording();
  }, [startRecording, stopAndTranscribe, callActive, isStarting, voiceState]);

  return {
    ...voice,
    recording,
    callActive,
    touch,
    press,
    // Mobile users get the interim transcript even with the desktop-only preview preference off.
    words: (liveTranscriptionPreview || touch) && recording && !question?.secret ? interimTranscript : '',
  };
}
