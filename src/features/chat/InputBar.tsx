import {
  useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref,
} from 'react';
import { ArrowUp, Command, Mic, Paperclip, Reply, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Keycap } from '@/components/ui/Keycap';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useSessionContext } from '@/contexts/SessionContext';
import { SecretField } from '@/features/questions/SecretField';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { useAgents } from '@/features/sessions/useAgents';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useInputHistory } from '@/hooks/useInputHistory';
import { useMentionMenu } from '@/hooks/useMentionMenu';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useTabCompletion } from '@/hooks/useTabCompletion';
import { formatWorkspacePathAddToChat, mergeAddToChatText } from './addToChat';
import { BetterCard } from './better/BetterCard';
import { useBetterPrompt } from './better/useBetterPrompt';
import { AttachedFiles, DropArea } from './box/AttachedFiles';
import { fileHold, filesSaid, leftOutWords, missingWords } from './box/attachmentWords';
import { BoxRow } from './box/BoxRow';
import { ComposerPrediction } from './box/ComposerPrediction';
import { fieldWords, type BoxState } from './box/boxState';
import { sendFailureText, withReply, type FieldQuestion, type SendMessage } from './box/field';
import { MentionMenu } from './box/MentionMenu';
import { getMentionQuery } from './box/mentions';
import { PillText } from './box/PillText';
import { SlashMenu } from './box/SlashMenu';
import { filterSlashCommands, getSlashCommandQuery, isKnownSlashCommand, slashTokenEnd, type SlashCommandOption } from './box/slashCommands';
import { hasResolvableLocalPath, markFiles } from './box/staging';
import { useAttachments } from './box/useAttachments';
import { useLeftAnswers } from './box/useLeftAnswers';
import type { Column } from './box/useColumn';
import { useVoiceDraft } from './box/useVoiceDraft';
import { clearComposerDrafts, composerDraftFor, filesBack, ownFiles, REATTACH, type StagedAttachment } from './composerDrafts';
import { fileMimeType } from './gatewayAttachments';
import { appendQuote, type MessageAction } from './messageActions';
import { UNKNOWN_DELIVERY, type GatewayUploadFile, type OutgoingUploadPayload, type SendResult, type UploadAttachmentDescriptor } from './types';

export interface InputBarProps {
  ref?: Ref<InputBarHandle>;
  /** The open question, while the field writes its answer. */
  question?: FieldQuestion;
  /** A folded question, approval or waiting message still takes precedence over a suggestion. */
  predictionsDisabled?: boolean;
  /** Sends the message. A result that says it was not sent keeps the text and the files in the composer. */
  onSend: SendMessage;
  /** What the box is for right now. It says so in the empty field and on the main button. */
  state?: BoxState;
  /** Another button of the box is the filled one. */
  quietMain?: boolean;
  /** The clock of the reply under way and its Stop, before Send. */
  running?: ReactNode;
  /** The list of what was asked in this chat. */
  prompts?: ReactNode;
  /** Model and effort, after the tools. */
  menus?: ReactNode;
  /** How much room the column has. On a phone Commands stands in a menu with other things, and Send is its arrow. */
  column?: Column;
  onWakeWordState?: (enabled: boolean, toggle: () => void) => void;
  /** Agent name for dynamic wake phrase (e.g., "Hey Helena") */
  agentName?: string;
  /** Opens the command palette. Without it the bar has no Commands. */
  onOpenCommandPalette?: () => void;
  /** Whether back handlers in the composer should run (false while another view hides the Chat pane). */
  backEnabled?: boolean;
}

export interface InputBarHandle {
  focus: () => void;
  injectText: (text: string, mode?: 'replace' | 'append') => void;
  compose?: (action: MessageAction, room?: string) => void;
  addWorkspacePath: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void>;
}

// eslint-disable-next-line react-refresh/only-export-components -- test helper export is intentional
export function resetInputBarComposerSnapshotForTests() {
  clearComposerDrafts();
}

const NOT_YET = 'Not sent';

/** The field of the message box with its bar, and the lines above it that belong to the draft. */
export function InputBar({
  ref, onSend, question, state = 'rest', quietMain = false, running, prompts, menus, column = 'wide',
  onWakeWordState, agentName = 'Agent', onOpenCommandPalette, backEnabled = true, predictionsDisabled = false,
}: InputBarProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const deferredResizeFrameRef = useRef<number | null>(null);
  const deferredResizeSettledFrameRef = useRef<number | null>(null);
  const sendErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { sessions, agentName: ctxAgentName, currentSession } = useSessionContext();
  const visit = useMemo(() => ({ room: currentSession }), [currentSession]);
  const currentVisitRef = useRef(visit);
  const questionRef = useRef(question);
  const draft = useMemo(() => composerDraftFor(currentSession ?? ''), [currentSession]);
  const {
    text: draftText, stagedAttachments, attachmentError, leftOut, missing, answering, recordings, unknown, reply,
    sending: isSending, sendingIds,
  } = useSyncExternalStore(draft.subscribe, draft.read, draft.read);
  // What is on its way belongs to the message that took it along, and not to the one being written now
  const own = useMemo(() => ownFiles({ stagedAttachments, sendingIds }), [stagedAttachments, sendingIds]);
  const { setAttachments: setStagedAttachments, setError: setAttachmentError } = draft;
  const holdId = useId();
  useLeftAnswers(currentSession);
  const online = useOnlineStatus();
  const [offlineSendBlocked, setOfflineSendBlocked] = useState(false);
  const [sendError, setSendError] = useState(false);
  /** The hold somebody tried to send against. It says so until the files stand differently. */
  const [pressedHold, setPressedHold] = useState<string | null>(null);

  // ─── Whose words the field holds ──────────────────────────────────────────
  // The chat's own draft, or the answer to the open question, which lives with the question. A draft
  // that was already there stays a draft: it is not an answer until somebody says so.
  const [setAside, setSetAside] = useState<{ visit: object; id: string } | null>(null);
  const hasDraft = draftText.trim() !== '';
  const asMessage = !question || (!question.secret && (own.length > 0 || draftText.startsWith('/')));
  const inTheWay = !asMessage && hasDraft && question.text === '' && !(setAside?.visit === visit && setAside.id === question.id);
  const answer = question && !asMessage && !inTheWay ? question : null;
  // Words that were an answer to a question that is over. They go nowhere before somebody says where.
  const leftOver = !question && hasDraft && answering !== undefined;
  const shown = answer ? answer.text : draftText;
  const recordedId = question && (question.secret || recordings?.has(question.id))
    ? question.id : recordings?.keys().next().value;
  const recorded = recordedId ? recordings?.get(recordedId) : undefined;

  /** Puts words where the field's words live now, and moves them when they turn into a command, or back. */
  const setFieldText = useCallback((text: string) => {
    const prior = draft.read();
    const open = questionRef.current;
    const command = text.startsWith('/');
    if (open && !open.secret && ownFiles(prior).length === 0) {
      if (answer && !(command && !prior.text.trim())) {
        open.write(text);
        return;
      }
      if (answer) open.write('');
      else if (prior.text.startsWith('/') && !command) {
        draft.update({ text: '' });
        open.write(text);
        return;
      }
    }
    draft.update({ text, answering: text.trim() ? prior.answering : undefined });
  }, [answer, draft]);

  // ─── Commands after a slash ───────────────────────────────────────────────
  const slashMenuId = useId();
  const [slashCommandQuery, setSlashCommandQuery] = useState<string | null>(null);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null);
  const slashSuggestions = useMemo(() => filterSlashCommands(slashCommandQuery), [slashCommandQuery]);
  const isSlashMenuOpen = slashSuggestions.length > 0 && slashCommandQuery !== dismissedSlashQuery;

  // Persistent command history (terminal-style up/down navigation)
  const inputHistory = useInputHistory();
  const { isNavigating, reset: resetHistory } = inputHistory;

  // Tab completion for session names
  const getSessionLabels = useMemo(() => {
    const labels = sessions.map((s) => {
      const sessionKey = s.sessionKey || s.key || s.id || '';
      return (
        s.label ||
        (sessionKey === 'agent:main:main'
          ? `${ctxAgentName} (main)`
          : sessionKey.split(':').pop()?.slice(0, 10) || sessionKey)
      );
    });
    return () => labels;
  }, [sessions, ctxAgentName]);
  const { handleKeyDown: handleTabKey, reset: resetTabCompletion } = useTabCompletion(getSessionLabels, inputRef);

  // As high as its text, from one line to seven: the style sheet has the limits
  const resizeInput = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }, []);

  const focusInput = useCallback(() => {
    (inputRef.current ?? secretRef.current)?.focus();
  }, []);

  const voice = useVoiceDraft({ draft, visit, room: currentSession, question, onSend, agentName });
  const { recording: isRecording, voiceState, wakeWordEnabled, toggleWakeWord, clearError: clearVoiceError } = voice;
  const canReference = backEnabled && !question && state !== 'asks' && !leftOver && !isRecording && !voice.isStarting && voiceState !== 'transcribing';
  const agents = useAgents();
  const agentIds = useMemo(() => new Set(agents.map(agent => agent.id.toLowerCase())), [agents]);
  const mention = useMentionMenu({
    agents, agentId: getSessionAgentId(currentSession), enabled: canReference,
    read: () => ({
      text: inputRef.current?.value ?? '',
      caret: inputRef.current?.selectionStart ?? 0,
      caretEnd: inputRef.current?.selectionEnd,
    }),
    apply: ({ text, caret }) => {
      const input = inputRef.current;
      if (!input || input.readOnly) return;
      input.value = text;
      setFieldText(text);
      resetTabCompletion();
      setSlashCommandQuery(null);
      resizeInput();
      input.focus();
      input.setSelectionRange(caret, caret);
    },
  });
  const { reset: resetMention, sync: syncMention } = mention;

  const scheduleDeferredResize = useCallback(() => {
    if (deferredResizeFrameRef.current !== null) cancelAnimationFrame(deferredResizeFrameRef.current);
    if (deferredResizeSettledFrameRef.current !== null) cancelAnimationFrame(deferredResizeSettledFrameRef.current);
    deferredResizeFrameRef.current = requestAnimationFrame(() => {
      resizeInput();
      deferredResizeSettledFrameRef.current = requestAnimationFrame(() => {
        resizeInput();
        const input = inputRef.current;
        if (!input) return;
        input.setSelectionRange(input.value.length, input.value.length);
      });
    });
  }, [resizeInput]);

  useEffect(() => () => {
    if (deferredResizeFrameRef.current !== null) cancelAnimationFrame(deferredResizeFrameRef.current);
    if (deferredResizeSettledFrameRef.current !== null) cancelAnimationFrame(deferredResizeSettledFrameRef.current);
    if (sendErrorTimerRef.current !== null) clearTimeout(sendErrorTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    questionRef.current = question;
    if (currentVisitRef.current === visit) return;
    currentVisitRef.current = visit;
    setSlashCommandQuery(null);
    setDismissedSlashQuery(null);
    setOfflineSendBlocked(false);
    resetTabCompletion();
    resetMention();
    if (inputHistory.isNavigating()) inputHistory.reset();
  }, [visit, question, inputHistory, resetTabCompletion, resetMention]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (input.value !== shown) {
      // Words that came from elsewhere (a recovered draft, another question, a pick that cleared the
      // answer) replace the visible text outside the input handler. Discard stale snapshots here, in
      // the room and mount showing them.
      if (isNavigating()) resetHistory();
      resetTabCompletion();
      setSlashCommandQuery(null);
      setDismissedSlashQuery(null);
      resetMention();
      input.value = shown;
    }
    resizeInput();
  }, [draft, shown, resizeInput, isNavigating, resetHistory, resetTabCompletion, resetMention]);

  // The masked field is another element. Whoever was writing goes on in it, and back again.
  const masked = Boolean(answer?.secret);
  const wasWriting = useRef(false);
  useLayoutEffect(() => {
    if (wasWriting.current) (masked ? secretRef.current : inputRef.current)?.focus();
  }, [masked]);
  const noteFocus = { onFocus: () => { wasWriting.current = true; }, onBlur: () => { wasWriting.current = false; } };

  const syncSlashStateFromInput = useCallback((input: HTMLTextAreaElement, reopen = false) => {
    const nextQuery = getSlashCommandQuery(input.value, input.selectionStart);
    setSlashCommandQuery(nextQuery);
    if (nextQuery === null || reopen) setDismissedSlashQuery(null);
    setSelectedSlashIndex(0);
    if (input.selectionStart === input.selectionEnd) syncMention(input.value, input.selectionStart, reopen);
    else resetMention();
  }, [syncMention, resetMention]);

  const openShortcut = (kind: '@' | '/' | '$') => {
    const input = inputRef.current;
    if (!input || input.readOnly || !canReference) return;
    const { value, selectionStart: at } = input;
    input.focus();
    if (kind === '/') {
      // Commands always lead. Keep every existing word as the command's arguments.
      const first = value.slice(0, slashTokenEnd(value));
      if (first !== '/' && !isKnownSlashCommand(first.toLowerCase())) {
        input.setRangeText(first ? '/ ' : '/', 0, 0);
      }
      input.setSelectionRange(1, 1);
    } else if (getMentionQuery(value, at)?.kind !== kind) {
      const before = at && !/[\s(<[{]/.test(value[at - 1]) ? ' ' : '';
      const after = at < value.length && !/[\s.,;:!?)}\]]/.test(value[at]) ? ' ' : '';
      input.setRangeText(before + kind + after, at, at);
      const caret = at + before.length + 1;
      input.setSelectionRange(caret, caret);
    } else input.setSelectionRange(at, at);
    setFieldText(input.value);
    resetTabCompletion();
    syncSlashStateFromInput(input, true);
    resizeInput();
  };

  const injectComposerText = useCallback((text: string, mode: 'replace' | 'append' = 'append') => {
    const input = inputRef.current;
    if (!input) return;
    input.value = mode === 'append' ? mergeAddToChatText(input.value, text) : text;
    setFieldText(input.value);
    syncSlashStateFromInput(input);
    resizeInput();
    focusInput();
    scheduleDeferredResize();
    input.setSelectionRange(input.value.length, input.value.length);
    resetTabCompletion();
  }, [focusInput, resetTabCompletion, resizeInput, scheduleDeferredResize, setFieldText, syncSlashStateFromInput]);

  // ─── Voice ────────────────────────────────────────────────────────────────
  useEffect(() => {
    onWakeWordState?.(wakeWordEnabled, toggleWakeWord);
  }, [wakeWordEnabled, toggleWakeWord, onWakeWordState]);
  // Keep the newest words of a long live preview in view once its height cap is reached.
  const voicePreviewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const preview = voicePreviewRef.current;
    if (preview) preview.scrollTop = preview.scrollHeight;
  }, [voice.words]);

  // ─── Files ────────────────────────────────────────────────────────────────
  const onStaged = useCallback((of: typeof draft) => {
    if (of === draft && currentVisitRef.current === visit) focusInput();
  }, [draft, visit, focusInput]);
  const {
    uploadsEnabled, pickerOff, attachmentPolicy, isDragging, dropHandlers, processFiles, removeStagedAttachment, retryAttachment,
    stageWorkspaceFileReference, buildFileReferenceDescriptor, fileAccept,
  } = useAttachments({ draft, inputRef, enabled: backEnabled, locked: isRecording || Boolean(question?.secret), onStaged });
  /** The message as it would go out now. The reply is separate from editable text and command history: only an ordinary send takes it along. */
  const messageOf = useCallback((words: string, to: typeof reply) => {
    const text = words.trim();
    const context = !text.startsWith('/') && state !== 'review' ? to : undefined;
    return { text, context, message: withReply(text, context) };
  }, [state]);
  const files = useMemo(
    () => markFiles(own, messageOf(draftText, reply).message, attachmentPolicy),
    [own, messageOf, draftText, reply, attachmentPolicy],
  );
  const tiles = sendingIds?.size ? [...stagedAttachments.filter(({ id }) => sendingIds.has(id)), ...files] : files;
  const hold = asMessage ? fileHold(files, leftOut, missing) : null;
  const holdWords = hold && (pressedHold === hold.key ? hold.pressed : hold.why);
  // A file cannot be part of an answer, so what was written goes with it as a message. One that came back has
  // the words of its own message with it
  const hadFiles = useRef(false);
  useLayoutEffect(() => {
    const some = own.length > 0;
    const first = own.some(({ returned }) => !returned) && !hadFiles.current;
    hadFiles.current = some;
    if (!first || !question || question.secret || !question.text.trim()) return;
    draft.update({ text: [draft.read().text, question.text].filter((words) => words.trim()).join('\n\n') });
    question.write('');
  }, [own, question, draft]);

  // Transcript actions belong to the ordinary message only, never a question, command or recording.
  const canCompose = !question && state !== 'asks' && state !== 'review' && !leftOver && !draftText.trimStart().startsWith('/')
    && !isRecording && !voice.isStarting && !isSending && !(unknown && !unknown.checked);
  useImperativeHandle(ref, () => ({
    focus: focusInput,
    injectText: injectComposerText,
    compose: canCompose ? (action: MessageAction, room?: string) => {
      const input = inputRef.current;
      if (!input || input.readOnly || draft.disposed || (room !== undefined && room !== currentSession)) return;
      if (action.kind === 'reply') {
        draft.update({ reply: action.reply });
        focusInput();
      } else {
        if (isNavigating()) resetHistory();
        injectComposerText(appendQuote(input.value, action.text), 'replace');
      }
    } : undefined,
    addWorkspacePath: async (path: string, kind: 'file' | 'directory', agentId?: string) => {
      if (kind === 'directory') {
        injectComposerText(formatWorkspacePathAddToChat({ source: 'Workspace', kind, path }), 'append');
        return;
      }
      await stageWorkspaceFileReference(path, agentId);
    },
  }), [focusInput, injectComposerText, stageWorkspaceFileReference, canCompose, currentSession, draft, isNavigating, resetHistory]);

  // ─── Better ───────────────────────────────────────────────────────────────
  // The button exists only when this Gateway listed the optional plugin's method at connect. The run
  // state lives outside the composer so a remount or a chat switch keeps it; the rewrite is only ever
  // written into this composer.
  const undecided = inTheWay || leftOver;
  const better = useBetterPrompt({
    sessionKey: currentSession,
    getDraft: useCallback(() => inputRef.current?.value ?? '', []),
    setDraft: useCallback((text: string) => injectComposerText(text, 'replace'), [injectComposerText]),
    getComposer: useCallback(() => inputRef.current, []),
    isLocked: useCallback(() => isRecording || Boolean(question?.secret) || undecided, [isRecording, question?.secret, undecided]),
  });
  const allowBetter = better.available && !question?.secret && !undecided;

  const showSlashMenu = isSlashMenuOpen && !isRecording && !question?.secret && !undecided;
  // Back mirrors Escape: dismiss the menu without touching the draft or the view.
  const dismissSlashMenu = useCallback(() => {
    setDismissedSlashQuery(slashCommandQuery);
    setSelectedSlashIndex(0);
  }, [slashCommandQuery]);
  useBackHandler(showSlashMenu && backEnabled, dismissSlashMenu);
  useBackHandler(mention.open, mention.dismiss);

  // ─── Sending ──────────────────────────────────────────────────────────────
  /** Nothing went out: the button says so without a word, and the text stays. */
  const refuse = useCallback(() => {
    setSendError(true);
    if (sendErrorTimerRef.current !== null) clearTimeout(sendErrorTimerRef.current);
    sendErrorTimerRef.current = setTimeout(() => {
      sendErrorTimerRef.current = null;
      setSendError(false);
    }, 400);
  }, []);

  const handleSend = useCallback(async (fromField: boolean) => {
    // The draft is locked while voice records; a voice send goes
    // straight to onSend and never through here.
    if (isRecording) return;
    if (question && !asMessage) {
      if (question.busy) return;
      // A file that has only just come in makes a message of what is written, and this press was for the answer
      if (!question.secret && ownFiles(draft.read()).length > 0) {
        refuse();
        return;
      }
      if (fromField && question.fresh?.()) {
        refuse();
        return;
      }
      // Enter behind a draft that is no answer would send what is picked in place of it
      if (inTheWay && fromField) {
        refuse();
        return;
      }
      const typed = answer && !answer.secret ? inputRef.current?.value : undefined;
      if (!question.ready && !typed?.trim()) {
        refuse();
        return;
      }
      setOfflineSendBlocked(!online);
      if (online) question.next(typed);
      return;
    }
    // The last send is still going out (files being read, `chat.send` not answered).
    // Its files stay in the composer until it answers, so sending now would send
    // them again as a second message.
    const delivery = draft.read().unknown;
    if (draft.disposed || draft.read().sending || (delivery && !delivery.checked) || leftOver) return;
    const { text, context, message } = messageOf(inputRef.current?.value ?? '', draft.read().reply);
    // The files as they are at this press, which can come before a file just pasted was drawn. All of them go,
    // or nothing does: a press that comes too early is told so, and is not kept for later.
    const going = draft.read().stagedAttachments;
    const { leftOut: without, missing: lost } = draft.read();
    const held = fileHold(markFiles(going, message, attachmentPolicy), without, lost);
    if (held) {
      setPressedHold(held.key);
      refuse();
      return;
    }
    if (!text && going.length === 0) {
      refuse();
      return;
    }

    // A message is never queued and then shown as sent. Offline, keep the draft and
    // attachments exactly where they are and say plainly that nothing went out.
    if (!online) {
      setOfflineSendBlocked(true);
      return;
    }
    setOfflineSendBlocked(false);

    const sentIds = new Set(going.map((item) => item.id));
    draft.update({ sending: true, sendingIds: sentIds });
    const written = draft.read().text;
    let dispatched = false;
    const recover = (reason: string | null, sent?: Extract<SendResult, { ok: false }>) => {
      const typed = draft.read().text;
      draft.update({
        text: [text, typed.trim() ? typed : ''].filter(Boolean).join('\n\n'),
        stagedAttachments: draft.read().stagedAttachments.map((item) => (sentIds.has(item.id) ? { ...item, returned: true } : item)),
        ...(reason === null ? {} : { attachmentError: reason }),
        ...(context ? { reply: context } : {}),
        ...(sent?.unconfirmed ? { unknown: { sendKey: sent.sendKey ?? '', text, reply: context, sentIds, voice: false } } : {}),
      });
    };
    try {
      // Without files it goes out in the same turn as its key
      const uploadPayload = going.length > 0 ? await payloadFor(going, buildFileReferenceDescriptor) : undefined;

      // Reading the files took a moment. Words written on meanwhile stay, and so does a message beside a
      // question that came up. When only another chat was opened, it goes out to its own chat all the same.
      const here = currentVisitRef.current === visit;
      if (draft.disposed || draft.read().text !== written || (context && draft.read().reply !== context)
        || (here && questionRef.current?.id !== question?.id)) return;
      if (text) inputHistory.addToHistory(text);

      const input = inputRef.current;
      if (here && input) {
        input.value = '';
        input.style.height = 'auto';
      }
      // From here on the field, its files and what is said of them are those of the next message
      draft.update({
        text: '', answering: undefined, attachmentError: null, ...(context ? { reply: undefined } : {}),
        outgoing: { text, reply: context, hadFiles: sentIds.size > 0 },
      });
      if (here) {
        resetTabCompletion();
        resetMention();
        setSlashCommandQuery(null);
        setDismissedSlashQuery(null);
        setSelectedSlashIndex(0);
      }

      dispatched = true;
      if (delivery) draft.update({ unknown: undefined });
      const sent = await onSend(message, undefined, uploadPayload);
      if (draft.disposed) return;
      if (sent && sent.ok === false) {
        recover(sent.unconfirmed ? null : sendFailureText(sent), sent);
        return;
      }
      draft.removeSent(sentIds);
      if (currentVisitRef.current === visit) clearVoiceError();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to prepare attachment payload.';
      if (dispatched) {
        recover(message);
      } else if (message.includes('does not expose a local path')) {
        setAttachmentError(`${message} Choose inline mode when available or attach from a local workspace path.`);
      } else {
        setAttachmentError(message);
      }
    } finally {
      draft.update({ sending: false, sendingIds: undefined, outgoing: undefined });
    }
  }, [
    isRecording, question, asMessage, inTheWay, answer, leftOver, refuse, messageOf,
    attachmentPolicy, inputHistory, online,
    buildFileReferenceDescriptor, onSend, clearVoiceError, draft, visit,
    setAttachmentError, resetTabCompletion, resetMention,
  ]);

  // ─── Keys ─────────────────────────────────────────────────────────────────
  const applySlashCommand = useCallback((option: SlashCommandOption) => {
    const input = inputRef.current;
    if (!input) return;
    // The caret can be inside an existing command. Keep everything from
    // its first separator onward, adding a space only for a bare command.
    const suffix = input.value.slice(slashTokenEnd(input.value)) || ' ';
    input.value = option.command + suffix;
    resizeInput();
    input.focus();
    const caret = option.command.length + 1;
    input.setSelectionRange(caret, caret);
    resetTabCompletion();
    setFieldText(input.value);
    setSlashCommandQuery(null);
    setDismissedSlashQuery(null);
    setSelectedSlashIndex(0);
    resetMention();
  }, [setFieldText, resizeInput, resetTabCompletion, resetMention]);

  /** Shows words from the history, or the draft from before it. */
  const showRecalled = (text: string) => {
    const input = inputRef.current;
    if (!input) return;
    input.value = text;
    setFieldText(text);
    syncSlashStateFromInput(input);
    resizeInput();
    input.setSelectionRange(text.length, text.length);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // IME composition guard: during active CJK composition the browser may
    // fire keydown for Enter/Escape/etc.  Let the IME handle them – acting
    // on these events causes ghost messages (issue #65).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    // Locked while voice records: Enter must not send the draft,
    // and the slash menu, tab completion and history recall must not rewrite it.
    // Everything else (caret keys, copy) stays native, and the left-Shift voice
    // shortcuts are window listeners, so nothing here stops them.
    if (isRecording) {
      if (e.key === 'Enter') e.preventDefault();
      return;
    }

    if (showSlashMenu) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedSlashIndex((index) => (index + 1) % slashSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedSlashIndex((index) => (index - 1 + slashSuggestions.length) % slashSuggestions.length);
        return;
      }
      // Only autocomplete on plain Enter/Tab (no modifiers) to preserve send shortcuts
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
        e.preventDefault();
        applySlashCommand(slashSuggestions[selectedSlashIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissSlashMenu();
        return;
      }
    }

    if (mention.open) {
      if (e.key === 'Tab' && e.shiftKey) return;
      if (mention.handleKeyDown(e)) return;
    }

    if ((e.key === 'Tab' || e.key === 'Escape') && handleTabKey(e)) return;

    // Escape leaves history navigation and puts back the draft that was there before it
    if (e.key === 'Escape' && inputHistory.isNavigating()) {
      e.preventDefault();
      showRecalled(inputHistory.reset());
      return;
    }

    // Enter sends and Shift+Enter makes a line. With Cmd or Ctrl it sends even with Shift held.
    if (e.key === 'Enter' && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      // A held key is one press: it chose a command from the list, or answered what was open before
      if (!e.repeat) void handleSend(true);
      return;
    }

    // Up arrow history behavior for single-line inputs:
    // 1) caret not at start -> move caret to start
    // 2) caret already at start -> load older history entry
    // Multi-line input keeps native ArrowUp behavior.
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      const input = inputRef.current;
      if (!input || input.value.includes('\n')) return;
      if (input.selectionStart !== 0 || input.selectionEnd !== 0) {
        e.preventDefault();
        input.setSelectionRange(0, 0);
        return;
      }
      const entry = inputHistory.navigateUp(input.value);
      if (entry === null) return;
      e.preventDefault();
      showRecalled(entry);
      return;
    }
    // Down arrow: navigate to newer history or back to draft
    if (e.key === 'ArrowDown' && !e.shiftKey && !e.metaKey && !e.ctrlKey && inputHistory.isNavigating()) {
      e.preventDefault();
      showRecalled(inputHistory.navigateDown() ?? '');
    }
  };

  const handleInput = () => {
    const input = inputRef.current;
    if (!input) return;
    setFieldText(input.value);
    syncSlashStateFromInput(input);
    resetTabCompletion();
    clearVoiceError();
    resizeInput();
  };

  // ─── What it says ─────────────────────────────────────────────────────────
  const empty = shown.trim() === '' && own.length === 0;
  const command = shown.startsWith('/') && asMessage;
  const main = question && !asMessage ? question.label : state === 'review' && !command && own.length === 0 ? 'Send back' : 'Send';
  const blocked = question && !asMessage
    ? question.busy || (!question.ready && empty) || (inTheWay && !question.ready) || isRecording
    : isRecording || leftOver || Boolean(unknown && !unknown.checked);
  const words = question ? fieldWords('asks', agentName) : fieldWords(state === 'asks' ? 'rest' : state, agentName);
  const micLabel = voice.callActive
    ? 'Voice input paused during call'
    : voice.isStarting
      ? 'Requesting microphone access'
      : voiceState === 'transcribing'
        ? 'Transcribing voice input'
        : isRecording ? 'Stop voice input and send' : 'Start voice input';
  // An answer does not wait for the message that is still going out
  const busy = isSending && asMessage;
  const mainButton = (
    <Button
      variant={quietMain ? 'outline' : 'main'}
      busy={busy}
      disabled={blocked}
      aria-disabled={hold ? true : undefined}
      aria-describedby={hold ? holdId : undefined}
      data-refused={sendError ? '' : undefined}
      aria-label={busy ? 'Sending message' : main === 'Send' ? 'Send message' : undefined}
      title={main === 'Send' ? 'Enter sends, Shift+Enter makes a new line' : undefined}
      className="box-main"
      // Send, Submit answer, Send back and Stop take each other's place, and with a command open Send denies it
      data-stands={`${main} ${state === 'ok' || state === 'review' ? state : ''}`}
      onClick={() => { void handleSend(false); }}
    >
      {main === 'Send' && column === 'slim' ? null : main}
      {main === 'Send' && <ArrowUp aria-hidden="true" />}
    </Button>
  );
  /** One quiet word on what helps right now. The equalizer and Stop say that the agent works. */
  const hint = question ? 'Answer the question'
    : own.length > 0 ? `${own.length} attached`
      : !empty ? <><Keycap>⇧ Enter</Keycap> new line</>
        : running || !onOpenCommandPalette ? null : <><Keycap>⌘K</Keycap> commands</>;

  return (
    <div className="box-write" {...dropHandlers}>
      {isDragging && <DropArea />}
      {showSlashMenu && <SlashMenu id={slashMenuId} commands={slashSuggestions} selected={selectedSlashIndex} onApply={applySlashCommand} />}
      {mention.open && (
        <MentionMenu id={mention.id} kind={mention.kind} status={mention.status} options={mention.options}
          selected={mention.selected} onPick={mention.pick} />
      )}

      {allowBetter && better.run && (
        <BetterCard run={better.run} onCancel={better.cancel} onDismiss={better.dismiss} onApply={better.apply} onUndo={better.undo} />
      )}
      <AttachedFiles
        items={tiles}
        sendingIds={sendingIds}
        onRemove={removeStagedAttachment}
        onRetry={retryAttachment}
        onEmptied={focusInput}
        onPreviewFailed={(id) => setStagedAttachments((items) => items.map((item) => (item.id === id
          ? { ...item, previewUrl: undefined, previewFailed: true } : item)))}
      />
      <p role="status" className="sr-only">
        {isDragging ? 'Drop files here' : hold && pressedHold === hold.key ? hold.pressed : filesSaid(tiles, sendingIds?.size ?? 0)}
      </p>
      {unknown && (
        <BoxRow
          role="status"
          tone="waiting"
          mark={<Lamp state="operator" />}
          actions={!unknown.checked && <WordButton onClick={() => draft.update({ unknown: { ...unknown, checked: true } })}>I checked chat</WordButton>}
        >
          {UNKNOWN_DELIVERY}
        </BoxRow>
      )}
      {leftOut && (
        <BoxRow
          role="status"
          tone="failed"
          mark={<Lamp state="error" />}
          actions={(
            <WordButton onClick={() => { draft.update({ leftOut: undefined }); focusInput(); }}>
              {leftOut.length === 1 ? 'Continue without it' : 'Continue without them'}
            </WordButton>
          )}
        >
          {leftOutWords(leftOut)}
        </BoxRow>
      )}
      {missing && (
        <BoxRow
          role="status"
          tone="failed"
          mark={<Lamp state="error" label={NOT_YET} />}
          actions={(
            <WordButton onClick={() => { draft.update({ missing: undefined }); focusInput(); }}>
              {own.length > 0 ? 'Continue as it is' : 'Continue without files'}
            </WordButton>
          )}
        >
          {missingWords(missing, filesBack(files))}
        </BoxRow>
      )}
      {attachmentError && attachmentError !== REATTACH && <BoxRow role="status" tone="failed" mark={<Lamp state="error" label={NOT_YET} />}>{attachmentError}</BoxRow>}
      {!online && offlineSendBlocked && (
        <BoxRow role="alert" tone="failed" mark={<Lamp state="error" />}>You are offline. This message was not sent.</BoxRow>
      )}
      {voice.error && <BoxRow role="alert" tone="failed" mark={<Lamp state="error" />}>{voice.error}</BoxRow>}
      {recorded && recordedId && (
        <BoxRow
          label={recorded.secret ? 'Private recording' : 'Recording for another question'}
          mark={<Mic aria-hidden="true" />}
          actions={(
            <>
              {question && question.id === recordedId && question.secret === recorded.secret && (
                <WordButton
                  tone="ink"
                  disabled={question.busy || !recorded.text}
                  aria-label={recorded.secret ? 'Submit private answer' : 'Submit recovered answer'}
                  onClick={() => { if (question.take(recorded.text)) draft.setRecording(recordedId); }}
                >
                  Submit
                </WordButton>
              )}
              <WordButton aria-label={recorded.secret ? 'Discard private recording' : 'Discard recording'} onClick={() => draft.setRecording(recordedId)}>
                Discard
              </WordButton>
            </>
          )}
        >
          {question?.id !== recordedId && !recorded.secret && <span className="box-row-lead">Recording for another question</span>}
          {recorded.secret ? (
            <SecretField aria-label="Recovered private answer" className="box-row-field" value={recorded.text} onValue={(text) => draft.setRecording(recordedId, { ...recorded, text })} />
          ) : (
            <input
              type="text"
              autoComplete="off"
              aria-label="Recovered voice answer"
              className="box-row-field"
              value={recorded.text}
              onChange={(e) => draft.setRecording(recordedId, { ...recorded, text: e.target.value })}
            />
          )}
        </BoxRow>
      )}
      {undecided && (
        <BoxRow
          role="status"
          mark={<Lamp state="off" />}
          actions={question ? (
            <>
              {!question.secret && (
                <WordButton
                  tone="ink"
                  // An answer has no files, so first somebody has to say that the words may go without them
                  disabled={question.busy || Boolean(missing || leftOut)}
                  onClick={() => {
                    question.write(draftText);
                    draft.update({ text: '', answering: undefined, reply: undefined, attachmentError: null });
                    focusInput();
                  }}
                >
                  Use for this question
                </WordButton>
              )}
              <WordButton onClick={() => { setSetAside({ visit, id: question.id }); wasWriting.current = true; focusInput(); }}>Write an answer instead</WordButton>
            </>
          ) : (
            <WordButton tone="ink" onClick={() => { draft.update({ answering: undefined, attachmentError: null }); focusInput(); }}>Use as a new message</WordButton>
          )}
        >
          The question changed. Your draft is still here.
        </BoxRow>
      )}

      {reply && !answer && !command && state !== 'review' && (
        <BoxRow
          role="status"
          mark={<Reply aria-hidden="true" />}
          actions={<ToolButton icon={X} label="Cancel reply" onClick={() => { draft.update({ reply: undefined }); focusInput(); }} />}
        >
          <span className="truncate" title={reply.excerpt}>
            <strong>Replying to {reply.sender}</strong>: {reply.excerpt}
          </span>
        </BoxRow>
      )}

      {/* One picker for photos and files. With no capture attribute the system sheet
          offers the photo library, the camera (where the platform supports it) and
          file browsers; the accept list controls which sources the sheet shows. */}
      <input
        ref={fileInputRef}
        type="file"
        accept={fileAccept}
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            processFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />
      {!predictionsDisabled && backEnabled && online && (state === 'rest' || state === 'working') &&
        !question && !reply && !recorded && !unknown && !answering && !showSlashMenu && !better.run &&
        !voice.callActive && !voice.isStarting && voiceState === 'idle' && !isDragging &&
        draftText === '' && stagedAttachments.length === 0 && (
          <ComposerPrediction
            inputRef={inputRef}
            draft={draft}
            idle={state === 'rest' && !isSending}
            onAccept={injectComposerText}
          />
        )}
      <div className="box-field">
        {masked && answer ? (
          <SecretField
            ref={secretRef}
            key={answer.id}
            aria-label="Private answer"
            placeholder="Write your private answer"
            className="box-text"
            value={answer.text}
            onValue={answer.write}
            disabled={answer.busy || answer.locked}
            {...noteFocus}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (!e.repeat) void handleSend(true);
            }}
          />
        ) : (
          // Uncontrolled textarea: value is read/written via inputRef.
          // This is intentional: useTabCompletion and history navigation
          // set input.value directly, which is safe without a `value` prop.
          // Do NOT add a `value={state}` prop without also passing a
          // setValue callback to useTabCompletion.
          <textarea
            ref={inputRef}
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            onSelect={(e) => syncSlashStateFromInput(e.currentTarget)}
            placeholder={words}
            aria-label="Message input"
            aria-autocomplete="list"
            aria-controls={mention.open ? mention.id : showSlashMenu ? slashMenuId : undefined}
            aria-activedescendant={mention.open && mention.options.length && mention.selected >= 0 ? `${mention.id}-${mention.selected}`
              : showSlashMenu ? `${slashMenuId}-${slashSuggestions[selectedSlashIndex].command.slice(1)}` : undefined}
            data-chat-composer=""
            readOnly={isRecording || Boolean(answer?.locked)}
            rows={1}
            className="box-text"
            {...noteFocus}
          />
        )}
        {!answer && !undecided && <PillText text={shown} agentIds={agentIds} source={inputRef} className="box-text" />}
        {/* Live transcription preview: its own line under the draft, never written into the textarea */}
        {voice.words && <div ref={voicePreviewRef} aria-live="polite" className="box-spoken type-small">{voice.words}</div>}
      </div>

      <div className="box-bar">
        <ToolButton
          icon={Paperclip}
          label={uploadsEnabled ? 'Attach photos or files' : 'Uploads disabled by configuration'}
          disabled={!uploadsEnabled || Boolean(question?.secret)}
          aria-disabled={pickerOff ? true : undefined}
          title={pickerOff ?? undefined}
          onClick={() => {
            // A finger sees no tooltip, so a press says what to do instead
            if (pickerOff) setAttachmentError(pickerOff);
            else fileInputRef.current?.click();
          }}
        />
        <ToolButton
          icon={Mic}
          label={micLabel}
          aria-pressed={isRecording}
          disabled={voice.isStarting || voiceState === 'transcribing' || voice.callActive || Boolean(question?.secret)}
          title={isRecording ? undefined : `${micLabel} (double Left Shift)`}
          onClick={voice.press}
        />
        {isRecording ? (
          <span className="box-voice">
            <Lamp state="operator" />
            <span className="text-operator-text">Recording</span>
            <span className="type-small box-voice-hint">{voice.touch ? 'Tap the microphone to send' : 'Left Shift sends it, twice in a row discards it'}</span>
            <ToolButton icon={X} label="Cancel voice recording" onClick={voice.discardRecording} />
          </span>
        ) : voiceState === 'transcribing' ? (
          <span className="box-voice"><Lamp state="live" /><span className="text-live-text">Transcribing</span></span>
        ) : (
          <>
            {canReference && (
              <div className="box-shortcuts" role="group" aria-label="Insert a reference">
                {(['@', '/', '$'] as const).map(kind => {
                  const label = kind === '@' ? 'Mention an agent' : kind === '/' ? 'Insert a command' : 'Use a skill';
                  return (
                    <button key={kind} type="button" aria-label={label} title={label} data-token={kind}
                      onMouseDown={event => event.preventDefault()} onClick={() => openShortcut(kind)}
                    >{kind}</button>
                  );
                })}
              </div>
            )}
            {prompts}
            {onOpenCommandPalette && column !== 'slim' && (
              <ToolButton icon={Command} label="Commands" title="Open the command palette (⌘K)" onClick={onOpenCommandPalette} />
            )}
            {menus}
          </>
        )}
        <div className="box-end">
          {!isRecording && hold && <span id={holdId} className="box-hint type-small" data-hold="">{holdWords}</span>}
          {!isRecording && !hold && hint && <span className="box-hint type-small">{hint}</span>}
          {allowBetter && !empty && (
            <ToolButton
              icon={Sparkles}
              label="Better: deepen this draft"
              word="Better"
              disabled={better.busy || isRecording || shown.trim() === ''}
              title={better.busy ? 'Better is already running in this chat' : 'Better: deepen this draft with the helper (read-only)'}
              data-better-native=""
              onClick={better.start}
            />
          )}
          {!isRecording && running}
          {mainButton}
        </div>
      </div>
    </div>
  );
}

/** The files of a message as the gateway takes them: references into the workspace, or attachments of their own. */
async function payloadFor(
  staged: StagedAttachment[],
  describe: (item: StagedAttachment, preparation: UploadAttachmentDescriptor['preparation']) => Promise<UploadAttachmentDescriptor>,
): Promise<OutgoingUploadPayload> {
  const descriptors: UploadAttachmentDescriptor[] = [];
  const gatewayFiles: GatewayUploadFile[] = [];
  for (const item of staged) {
    if (item.mode === 'gateway_attachment') {
      descriptors.push({
        id: item.id,
        origin: 'upload',
        mode: 'gateway_attachment',
        name: item.file.name,
        mimeType: fileMimeType(item.file),
        sizeBytes: item.file.size,
        policy: { forwardToSubagents: false },
      });
      gatewayFiles.push({ descriptorId: item.id, file: item.file, origin: item.fromPaste ? 'paste' : 'file' });
      continue;
    }
    descriptors.push(await describe(item, {
      sourceMode: 'file_reference',
      finalMode: 'file_reference',
      outcome: 'file_reference_ready',
      reason: 'Sent as file reference.',
      originalMimeType: item.file.type || 'application/octet-stream',
      originalSizeBytes: item.file.size,
      localPathAvailable: hasResolvableLocalPath(item.file),
    }));
  }
  return {
    descriptors,
    manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: true },
    ...(gatewayFiles.length > 0 ? { gatewayFiles } : {}),
  };
}
