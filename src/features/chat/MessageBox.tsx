import { memo, useCallback, useMemo, useRef, useState, type Ref } from 'react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { Toast } from '@/components/ui/Toast';
import { useCommandOk } from '@/features/approvals/useCommandOk';
import type { ApprovalDecision } from '@/features/attention/execApprovals';
import { useQuestionControl } from '@/features/questions/useQuestionControl';
import { useFreshPress } from '@/hooks/useFreshPress';
import { isFresh } from '@/lib/freshPress';
import { ApprovalNeed, EndedCommand, FoldedApproval } from './box/ApprovalNeed';
import { boxLamp, boxState } from './box/boxState';
import './box/box.css';
import type { FieldQuestion, SendMessage } from './box/field';
import { LiveHorizon } from './box/LiveHorizon';
import { ModelMenus, ModelNotes } from './box/ModelMenus';
import type { BoxAgent } from './box/NeedFrame';
import type { ChatNeeds } from './box/needs';
import { FoldedQuestion, QuestionNeed } from './box/QuestionNeed';
import { Prompts, type PromptsProps } from './box/Prompts';
import { FailedNeed, ReviewNeed } from './box/RunNeeds';
import { useColumn } from './box/useColumn';
import { WaitingMessages } from './box/WaitingMessages';
import { RunTime } from './components/RunClock';
import { useModelEffort } from './components/useModelEffort';
import { InputBar, type InputBarHandle } from './InputBar';
import type { Intervention } from './useIntervention';

export interface MessageBoxProps {
  ref?: Ref<InputBarHandle>;
  agentName: string;
  /** The letters of the agent's key, told apart from every other agent's. */
  agentLetters?: string;
  agentId?: string;
  onSend: SendMessage;
  /** Stops the reply on screen. */
  onAbort: () => void;
  isGenerating: boolean;
  intervention?: Intervention;
  /** What this chat waits for: questions, OKs, a failed run, a task to review. */
  needs?: ChatNeeds;
  /** What was asked in this chat, for the list behind Prompts. */
  prompts?: PromptsProps;
  onWakeWordState?: (enabled: boolean, toggle: () => void) => void;
  showCommandPaletteButton?: boolean;
  onOpenCommandPalette?: () => void;
  /** False while another view hides the chat. */
  backEnabled?: boolean;
  performanceMode?: boolean;
}

const NO_NEEDS: ChatNeeds = {
  questions: [], approvals: [], ended: [], commands: { forget: () => {}, reload: () => {} }, reloadPlugins: () => {},
};

/** The whole foot of a chat: what the agent needs, what waits, and the field to write in. */
export const MessageBox = memo(function MessageBox({
  ref, agentName, agentLetters, agentId, onSend, onAbort, isGenerating, intervention, needs = NO_NEEDS, prompts, onWakeWordState,
  showCommandPaletteButton = false, onOpenCommandPalette, backEnabled = true, performanceMode,
}: MessageBoxProps) {
  const foot = useRef<HTMLDivElement>(null);
  const bar = useRef<InputBarHandle | null>(null);
  const attachBar = useCallback((handle: InputBarHandle | null) => {
    bar.current = handle;
    if (typeof ref === 'function') ref(handle);
    else if (ref) ref.current = handle;
  }, [ref]);
  const focusField = useCallback(() => bar.current?.focus(), []);
  useFreshPress(foot);
  /** What the box asks for has only just come up: a press on its way was meant for the box before that. */
  const isNeedFresh = useCallback(() => isFresh(foot.current?.querySelector('.box-need')), []);
  const column = useColumn(foot);
  const model = useModelEffort();
  const agent = useMemo<BoxAgent>(() => ({ name: agentName, letters: agentLetters ?? (agentName.trim().charAt(0).toUpperCase() || 'A'), id: agentId }), [agentName, agentLetters, agentId]);

  // ─── What is open ─────────────────────────────────────────────────────────
  // An OK comes before a question, and one thing is open at a time. The others stand as one line each.
  const { questions, approvals, ended, failure, review, readOnlyQuestions = false, disconnected = false } = needs;
  const [pickedQuestion, setPickedQuestion] = useState<string>();
  const [folded, setFolded] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const control = useQuestionControl(questions, { selectedId: pickedQuestion, onSelect: setPickedQuestion, disabled: disconnected || readOnlyQuestions });
  const questionId = control?.prompt.id;

  const [pickedApproval, setPickedApproval] = useState<string>();
  const place = Math.max(0, approvals.findIndex(({ id }) => id === pickedApproval));
  const waiting = approvals.at(place);
  const command = useCommandOk(waiting?.kind === 'command' ? waiting.command : null, needs.commands);
  const [decidedHere, setDecidedHere] = useState<readonly string[]>([]);
  const decide = useCallback(async (decision: ApprovalDecision, withdrawn = false) => {
    if (!command) return true;
    const { id } = command.approval;
    // Noted before the list lets go of it, and taken back when it was not taken
    setDecidedHere((ids) => [...ids.slice(-20), id]);
    const taken = await command.decide(decision, withdrawn ? 'withdrawn' : undefined);
    if (!taken) setDecidedHere((ids) => ids.filter((one) => one !== id));
    return taken;
  }, [command]);
  const over = ended.at(-1);

  const questionFirst = Boolean(waiting && questionId && opened === questionId);
  const asks = Boolean(control) && folded !== questionId && (!waiting || questionFirst);
  const wantsOk = Boolean(waiting) && !questionFirst;
  const state = boxState({ working: isGenerating, ok: wantsOk, asks, review: Boolean(review), failed: Boolean(failure) });
  const needsYou = Boolean(waiting || control);
  const openQuestion = () => {
    if (!questionId) return;
    setFolded(null);
    setOpened(questionId);
  };

  // ─── Sending ──────────────────────────────────────────────────────────────
  const denies = wantsOk && waiting?.kind === 'command' && waiting.command.decisions.includes('deny');
  const sendBack = state === 'review' ? review?.sendBack : undefined;
  const send = useCallback<SendMessage>(async (text, attachments, uploadPayload) => {
    // A start with a slash is a command, whatever the box is open for. And nobody denies a command, or sends
    // a task back, with a message they were already sending when it came up.
    if (!text.startsWith('/') && !isNeedFresh()) {
      if (denies && !await decide('deny', true)) {
        return { ok: false, said: true, error: 'This was not sent, because the command before it could not be denied.' };
      }
      if (sendBack && !uploadPayload) {
        const arrived = await sendBack(text.replace(/^\[voice\] /, ''));
        return arrived ? { ok: true } : { ok: false, said: true, error: 'The task was not sent back. Your words are still here.' };
      }
    }
    return onSend(text, attachments, uploadPayload);
  }, [denies, decide, sendBack, onSend, isNeedFresh]);

  const field: FieldQuestion | undefined = asks && control && !readOnlyQuestions ? {
    id: control.prompt.id,
    text: control.draft.freeText,
    secret: Boolean(control.question.isSecret),
    busy: control.busy,
    locked: !control.writable,
    ready: control.answered,
    label: control.mainLabel,
    write: control.write,
    fresh: isNeedFresh,
    next: control.next,
    take: control.hear,
  } : undefined;

  const canStop = isGenerating && intervention?.canStop === true;
  const commands = showCommandPaletteButton ? onOpenCommandPalette : undefined;
  const quietMain = wantsOk || state === 'review' || (state === 'failed' && !disconnected && Boolean(failure?.again || failure?.retry));

  return (
    <div ref={foot} className="chat-foot" data-state={state}>
      {needs.toast && <div className="box-toast"><Toast control={needs.toast} /></div>}
      {state === 'working' && !needsYou && <LiveHorizon performanceMode={performanceMode} />}
      <div className="box">
        {/* In the margin, level with the first line. Your own light: dark until you write, or until something waits for you */}
        <Lamp className="box-lamp" state={needsYou ? 'operator' : boxLamp(state)} />
        {over && !decidedHere.includes(over.approval.id) && <EndedCommand key={over.approval.id} ended={over} />}
        {waiting && (wantsOk ? (
          <ApprovalNeed
            agent={agent}
            waiting={waiting}
            command={command}
            onDecide={(decision) => { void decide(decision); }}
            disabled={disconnected}
            place={{ at: place, count: approvals.length, show: (to) => setPickedApproval(approvals[to]?.id) }}
            reloadPlugins={needs.reloadPlugins}
            onLeave={focusField}
          />
        ) : <FoldedApproval agent={agent} waiting={waiting} onOpen={() => setOpened(null)} />)}
        {control && (asks ? (
          <QuestionNeed
            control={control}
            agent={agent}
            readOnly={readOnlyQuestions}
            enabled={backEnabled}
            opened={opened === questionId}
            onFold={() => { setFolded(control.prompt.id); setOpened(null); }}
            onLeave={focusField}
          />
        ) : <FoldedQuestion control={control} agent={agent} onOpen={openQuestion} />)}
        {state === 'review' && review && <ReviewNeed key={review.id} review={review} />}
        {state === 'failed' && failure && <FailedNeed key={failure.key ?? `${failure.what} ${failure.at}`} failure={failure} disconnected={disconnected} onLeave={focusField} />}
        {intervention && <WaitingMessages value={intervention} />}
        <ModelNotes model={model} />
        <InputBar
          ref={attachBar}
          onSend={send}
          question={field}
          predictionsDisabled={needsYou || Boolean(intervention?.rows.length || intervention?.more)}
          state={state === 'ok' && !denies ? (isGenerating ? 'working' : 'rest') : state}
          quietMain={quietMain}
          column={column}
          prompts={prompts && <Prompts {...prompts} />}
          menus={<ModelMenus model={model} column={column} onCommands={commands} />}
          running={canStop && state === 'working' && (
            <>
              <span className="box-clock type-mono text-live-text"><RunTime /></span>
              <Button aria-label="Stop this reply" data-stands="stop" title="Stops this reply. Background processes are separate." onClick={onAbort}>Stop</Button>
            </>
          )}
          onWakeWordState={onWakeWordState}
          agentName={agentName}
          onOpenCommandPalette={commands}
          backEnabled={backEnabled}
        />
      </div>
    </div>
  );
});
