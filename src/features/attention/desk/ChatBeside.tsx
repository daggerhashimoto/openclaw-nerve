import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, X } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { RuleNode } from '@/components/ui/Diamond';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { describeAgentParty } from '@/features/chat/agentMessages';
import { transcriptWaits, useChatNeeds } from '@/features/chat/box/needs';
import { composerDraftFor } from '@/features/chat/composerDrafts';
import { RunClock } from '@/features/chat/components/RunClock';
import { HandedChat } from '@/features/chat/HandedChat';
import { buildUserMessage } from '@/features/chat/operations/sendMessage';
import type { DescribeParty } from '@/features/chat/transcript/env';
import { Transcript } from '@/features/chat/transcript/Transcript';
import { TranscriptReferences } from '@/features/chat/transcript/TranscriptReferences';
import { useReadingPlace } from '@/features/chat/transcript/useReadingPlace';
import { useVisibleReply } from '@/features/chat/transcript/useVisibleReply';
import type { ChatMsg } from '@/features/chat/types';
import { useCronWords } from '@/features/chat/useCronWords';
import { useSteadyEnv } from '@/features/chat/useSteadyEnv';
import { SessionPlanProvider, SessionPlanSource, type SessionPlan } from '@/features/progress/SessionPlan';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { useAskedQuestions, useQuestionsContext } from '@/features/questions/QuestionsContext';
import { questionTranscript } from '@/features/questions/questionSummaryRows';
import { SecretField } from '@/features/questions/SecretField';
import { questionStands, useQuestionControl } from '@/features/questions/useQuestionControl';
import { replyIndex } from '@/features/sessions/replyMarkers';
import { isDeletedChat } from '@/features/sessions/sessionDeletion';
import { resolveAgentFamilyId } from '@/features/sessions/sessionKeys';
import { useAgents } from '@/features/sessions/useAgents';
import { FRESH } from '@/lib/freshPress';
import { isComposing } from '@/lib/isComposing';
import { sessionPaneState } from '@/lib/paneState';
import { getSessionKey } from '@/types';
import { endedCommand, resolveApproval } from '../execApprovals';
import { canSend, startSend } from '../replies';
import type { WorkingSlotsBoard } from '../slots/buildWorkingSlots';
import { useEscapeWithin } from '../triage';
import { useReplyBusy } from '../useInlineReplies';
import { useDeskEnv } from './deskEnv';
import { useOtherChat } from './useOtherChat';
import { WorkingBar } from './Working';

const NO_OLDER = { state: 'idle' as const, error: null, start: false, reloaded: false, hidden: false };

interface ChatBesideProps {
  sessionKey: string;
  /** The Desk is on screen. */
  active: boolean;
  board: WorkingSlotsBoard;
  onClose: () => void;
  /** Sends the answer of a question that waits in this chat, after the time for Undo. */
  onAnswer: (prompt: QuestionPrompt) => void;
}

/**
 * A chat beside the Desk, so that it can be read before one decides. It has a transcript and a field of its
 * own, and never touches the chat that is open in Chat.
 */
export function ChatBeside(props: ChatBesideProps) {
  return <SessionPlanProvider><Beside key={props.sessionKey} {...props} /></SessionPlanProvider>;
}

function Beside({ sessionKey, active, board, onClose, onAnswer }: ChatBesideProps) {
  const { sessions, busyState, agentStatus, agentName: mainName, replyMarkers, markSessionRead } = useSessionContext();
  const { onOpen, showChat, chatOf, person } = useDeskEnv();
  const chat = useOtherChat(sessionKey, active);
  const needs = useChatNeeds(sessionKey, active);
  const waits = useMemo(() => transcriptWaits(needs), [needs]);
  const asked = useAskedQuestions();
  const agentId = useMemo(() => resolveAgentFamilyId(sessionKey, sessions) ?? undefined, [sessionKey, sessions]);
  const agents = useAgents();
  const agent = person(agentId);
  const name = agent?.name ?? 'Agent';
  const names = chatOf(sessionKey);
  const session = sessions.find((one) => getSessionKey(one) === sessionKey);
  const title = useId();

  // A message shows at once, and stays until the history has it
  const [sent, setSent] = useState<ChatMsg | null>(null);
  const messages = useMemo(() => {
    const shown = asked ? { ...asked, prompts: asked.known } : undefined;
    const rows = sent && !chat.messages.some((row) => row.role === 'user' && row.timestamp >= sent.timestamp && row.rawText.trim() === sent.rawText.trim())
      ? [...chat.messages, sent] : [...chat.messages];
    return questionTranscript(rows, [], shown, sessionKey).chatMessages;
  }, [asked, chat.messages, sent, sessionKey]);

  const running = chat.run !== null;
  const start = chat.run?.startedAt ?? null;
  const [plan, setPlan] = useState<SessionPlan | null>(null);
  const describeParty = useCallback<DescribeParty>((who) => describeAgentParty(who, sessions, mainName), [sessions, mainName]);
  const cronWords = useCronWords(sessionKey.includes(':cron:'));
  const env = useSteadyEnv({
    agentName: name, agentLetters: agent?.letters, agentId, sessionKey, describeParty, onOpenSession: showChat, cronWords, HandedWork: HandedChat,
  }, messages);
  const { scrollRef, contentRef, onScroll, stay, away, reading, unread, toEnd } = useReadingPlace({ roomKey: sessionKey, messages, text: chat.run?.text ?? '', olderHistory: NO_OLDER, hasMore: false });
  // A reply that was read here is read
  const marker = replyMarkers?.get(sessionKey);
  const unseen = messages[replyIndex(messages, marker)];
  useVisibleReply(scrollRef, sessionKey, marker, unseen, active && Boolean(unseen), markSessionRead);

  const root = useRef<HTMLElement>(null);
  useEscapeWithin(root, onClose);
  const state = session ? sessionPaneState(session, { busyState, agentStatus, awaitingSessions: needs.questions.length > 0 ? { [sessionKey]: true } : undefined }) : 'off';
  return (
    <aside ref={root} data-owns-escape="" data-testid="desk-chat" aria-labelledby={title} className="desk-beside">
      <SessionPlanSource active={active} chatKey={sessionKey} session={session} agentId={agentId} runStartedAt={start} running={running} onPlan={setPlan} />
      <RuleNode className="left-[-0.5px] top-[-0.5px]" />
      <WorkingBar board={board} onClose={onClose} />
      <header className="desk-beside-head">
        <AgentKey name={name} letters={agent?.letters} agentId={agentId} state={state} />
        <div>
          <h2 id={title} tabIndex={-1} data-chat-title="" className="type-title truncate">{names.title}</h2>
          <p className="type-small">{names.kind}</p>
        </div>
        <ToolButton icon={ArrowUpRight} label="Open in Chat" onClick={() => onOpen({ type: 'session', key: sessionKey })} />
        <ToolButton icon={X} label="Close the chat" onClick={onClose} />
      </header>
      <RunClock start={start} visible={active}>
        <div className="desk-beside-view chat-view">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            onClickCapture={(event) => { if (event.target instanceof Element && event.target.closest('[aria-expanded]')) stay(); }}
            role="log"
            aria-label={`Chat: ${names.title}`}
            aria-busy={!chat.loaded}
            tabIndex={0}
            data-reading={reading ? '' : undefined}
            className="chat-scroll"
          >
            <div ref={contentRef} className="chat-log">
              {chat.error && (
                <p role="alert" className="desk-beside-note type-small">
                  {chat.loaded ? 'The latest messages could not be read' : 'This chat could not be read'} ({chat.error}). <WordButton onClick={chat.reload}>Try again</WordButton>
                </p>
              )}
              {chat.loaded && messages.length === 0 && !running && <p className="desk-beside-note type-small">Nothing said here yet.</p>}
              <TranscriptReferences agents={agents} agentId={agentId}>
                <Transcript form="pane" messages={messages} env={env} run={chat.run} plan={plan} waits={waits} newFrom={unseen} />
              </TranscriptReferences>
            </div>
          </div>
          {!chat.loaded && !chat.error && <div className="pointer-events-none absolute inset-0"><LoadingStatus label="Loading messages" fill /></div>}
          {away && (
            <Button size="small" className="chat-latest" onClick={toEnd}>{unread > 0 ? `Latest message, ${unread} new` : 'Latest message'}</Button>
          )}
        </div>
      </RunClock>
      <ReplyTo sessionKey={sessionKey} name={name} needs={needs} onAnswer={onAnswer} onSending={setSent} onSent={chat.reload} />
    </aside>
  );
}

interface ReplyToProps extends Pick<ChatBesideProps, 'sessionKey' | 'onAnswer'> {
  name: string;
  needs: ReturnType<typeof useChatNeeds>;
  onSending: (message: ChatMsg | null) => void;
  onSent: () => void;
}

/**
 * The field at the foot of the chat. While a question waits there, the words are its answer. One that was
 * answered on the Desk is not in `needs` any more, though its answer may still wait for Undo: then the words
 * are a message, and the answer goes out before it.
 */
function ReplyTo({ sessionKey, name, needs, onAnswer, onSending, onSent }: ReplyToProps) {
  const { replies } = useDeskEnv();
  const { rpc } = useGateway();
  const questions = useQuestionsContext();
  const control = useQuestionControl(needs.questions, { disabled: needs.disconnected || needs.readOnlyQuestions });
  const busy = useReplyBusy(replies.store, sessionKey);
  const [draft, setDraft] = useState('');
  // Words that were there before the question came are a message, and stay one
  const waits = control && !needs.readOnlyQuestions ? control : null;
  const asks = draft.trim() ? null : waits;
  const [error, setError] = useState<string | null>(null);
  const text = asks ? asks.draft.freeText : draft;
  const command = needs.approvals.find((one) => one.kind === 'command');
  const sending = useRef(false);
  // A press that was on its way when something came up was not meant for it
  const cameAt = useRef(0);
  const what = `${command?.id} ${waits ? questionStands(waits) : ''}`;
  useEffect(() => { cameAt.current = performance.now(); }, [what]);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);

  async function send() {
    const isFresh = performance.now() - cameAt.current < FRESH.ms;
    if (asks) {
      if (asks.busy || isFresh) return;
      if (asks.mainLabel === 'Next' || asks.missing > 0) asks.next();
      else if (!questions?.readTyped(asks.prompt.id)) onAnswer(asks.prompt);
      return;
    }
    if (sending.current || !canSend(replies, sessionKey, busy, draft)) return;
    sending.current = true;
    try {
      await sendMessage(isFresh);
    } finally {
      sending.current = false;
    }
  }

  /** What was not sent stays with its chat: here, or in its own message box once this one was closed. */
  function giveBack(written: string, why: string) {
    if (shown.current) {
      onSending(null);
      setError(why);
      return;
    }
    const box = composerDraftFor(sessionKey);
    const { text: before } = box.read();
    box.update({ text: before.trim() ? `${before}\n\n${written}` : written, attachmentError: why });
  }

  async function sendMessage(isFresh: boolean) {
    setError(null);
    const written = draft;
    onSending(buildUserMessage({ text: written.trim() }).msg);
    // What was decided here goes out in the order it was made, before anything else is said
    const stuck = await replies.store.settle(sessionKey);
    if (stuck !== null) {
      giveBack(written, `This was not sent, because what you decided before it did not go through. ${stuck}`);
      return;
    }
    // Something else is asked of the agent, so the command it waits with does not run
    if (command?.kind === 'command' && !isFresh && !endedCommand(command.id)) {
      try {
        await resolveApproval(rpc, command.id, 'deny', 'withdrawn');
        needs.commands.forget(command.id);
      } catch {
        giveBack(written, 'This was not sent, because the command before it could not be denied.');
        return;
      }
    }
    if (!shown.current && isDeletedChat(sessionKey)) return;
    const started = startSend(replies, sessionKey, false, written, 'chat');
    const accepted = started && await started;
    if (accepted) {
      setDraft((now) => (now === written ? '' : now));
      onSent();
      return;
    }
    giveBack(written, replies.store.get(sessionKey)?.error ?? 'This was not sent. Your words are still here.');
  }

  // The answer of the run stands in the transcript; the store has nothing more to keep of it
  useEffect(() => () => {
    const reply = replies.store.get(sessionKey);
    if (reply?.origin === 'chat' && reply.status !== 'working') replies.store.dismiss(sessionKey);
  }, [replies.store, sessionKey]);

  const label = `Reply to ${name}`;
  const shared = {
    'aria-label': label,
    placeholder: label,
    className: 'desk-ask-text',
    onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      if (isComposing(event) || event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      if (!event.repeat) void send();
    },
  };
  // Without words Send leads to the field, as in the box of the Desk
  const ready = asks ? !asks.busy : canSend(replies, sessionKey, busy, draft.trim() || 'words');
  const empty = asks ? !asks.answered && !text.trim() : !draft.trim();
  return (
    <div className="desk-beside-foot">
      {asks && <p className="sr-only" role="status">{`${name} waits for an answer: ${asks.question.question}`}</p>}
      {(error ?? asks?.error) && <p role="alert" className="type-small text-red-text">{error ?? asks?.error}</p>}
      {waits && !asks && <p role="status" className="type-small">{name} asks something. What you wrote goes out as a message, and not as the answer.</p>}
      {asks?.notice && <p role="status" className="type-small text-operator-text">{asks.notice}</p>}
      <form className="surface-plate desk-ask-plate is-reply" data-line="field" data-question={asks?.prompt.id} onSubmit={(event) => {
        event.preventDefault();
        if (empty) event.currentTarget.querySelector<HTMLElement>('.desk-ask-text')?.focus();
        else void send();
      }}>
        {asks?.question.isSecret
          ? <SecretField key={asks.question.questionId} value={text} onValue={asks.write} disabled={!asks.writable} {...shared} />
          : <textarea rows={1} value={text} maxLength={20000} onChange={(event) => (asks ? asks.write(event.target.value) : setDraft(event.target.value))} {...shared} />}
        {!replies.connected
          ? <span className="type-small whitespace-nowrap" role="status">{replies.connecting ? 'Connecting' : 'Not connected'}</span>
          : !asks && busy && <span className="type-small whitespace-nowrap" role="status">Waiting for {name}</span>}
        <Button type="submit" size="row" disabled={!ready} className="desk-ask-send">Send</Button>
      </form>
    </div>
  );
}
