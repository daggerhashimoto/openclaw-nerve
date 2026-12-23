import { useEffect, useLayoutEffect, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { ToolButton } from '@/components/ui/ToolButton';
import { Button } from '@/components/ui/button';
import {
  QuestionNotes, QuestionOptions, QuestionPlace, QuestionTimeLeft, QuestionWords, WaitingArrows,
} from '@/features/questions/QuestionControls';
import type { QuestionControl } from '@/features/questions/useQuestionControl';
import { QUESTION_ATTRIBUTE, useQuestionKeys } from '@/features/questions/useQuestionKeys';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { BoxRow } from './BoxRow';
import { NeedFrame, type BoxAgent } from './NeedFrame';

interface QuestionNeedProps {
  control: QuestionControl;
  agent: BoxAgent;
  /** This connection may read the question but not answer it. */
  readOnly?: boolean;
  /** Its keys work: the chat is on screen. */
  enabled: boolean;
  /** It was opened by hand, so it takes the focus even from the field. */
  opened: boolean;
  onFold: () => void;
  /** It goes away while the focus is in it. */
  onLeave: () => void;
}

/** Typing somewhere, or standing on something that has the keys. */
function isElsewhere(target: Element | null, box: Element | null): boolean {
  return Boolean(target && target !== document.body && !box?.contains(target));
}

/** The agent's question at the top of the box. Its own answer is written in the field below. */
export function QuestionNeed({ control, agent, readOnly = false, enabled, opened, onFold, onLeave }: QuestionNeedProps) {
  const root = useRef<HTMLElement>(null);
  const { prompt, question, requests } = control;
  useQuestionKeys(root, control, { everywhere: true, enabled });

  // A new question takes the focus when nobody is typing, without scrolling the transcript
  const { id } = prompt;
  useEffect(() => {
    if (enabled && (opened || !document.activeElement || document.activeElement === document.body)) root.current?.focus({ preventScroll: true });
  }, [id, enabled, opened]);

  const latest = useRef({ onFold, onLeave });
  useEffect(() => { latest.current = { onFold, onLeave }; });
  useLayoutEffect(() => {
    const section = root.current;
    return () => {
      const { onLeave: leave } = latest.current;
      if (section?.contains(document.activeElement)) queueMicrotask(leave);
    };
  }, []);

  // On the document, so that it comes before the shortcut that stops a reply and after the field's own use of the key
  useEffect(() => {
    if (!enabled) return;
    function press(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || isModalDialogOpen()) return;
      const target = event.target instanceof Element ? event.target : null;
      if (isElsewhere(target, root.current?.closest('.box') ?? null)) return;
      event.preventDefault();
      latest.current.onFold();
    }
    document.addEventListener('keydown', press);
    return () => document.removeEventListener('keydown', press);
  }, [enabled]);

  return (
    <NeedFrame
      ref={root}
      tabIndex={-1}
      agent={agent}
      state="operator"
      aria-label={`${agent.name} asks a question`}
      aria-busy={control.busy || undefined}
      title={<><QuestionPlace control={control} />{question.question}</>}
      aside={(
        <>
          <QuestionTimeLeft control={control} />
          <WaitingArrows {...requests} what="question" />
          <QuestionWords control={control} />
        </>
      )}
      beside={<ToolButton icon={ChevronDown} label="Fold the question" title="Fold the question (Escape)" className="box-fold" onClick={onFold} />}
      {...{ [QUESTION_ATTRIBUTE]: prompt.id }}
    >
      {prompt.requesterSessionKey && <p className="type-small break-all">From {prompt.sessionKey}</p>}
      {prompt.message && <p className="box-need-message type-small">{prompt.message}</p>}
      {question.isSecret && <p className="type-small">Only the agent gets your answer. It is hidden here and not kept.</p>}
      <QuestionOptions key={`${id} ${control.at}`} control={control} size={44} labelWidth={210} />
      {readOnly && <p className="type-small">This connection cannot answer questions. Answer in OpenClaw.</p>}
      <QuestionNotes control={control} />
    </NeedFrame>
  );
}

/** The question folded to one line. The box works as usual then. */
export function FoldedQuestion({ control, agent, onOpen }: { control: QuestionControl; agent: BoxAgent; onOpen: () => void }) {
  return (
    <BoxRow
      size={44}
      label={`${agent.name} asks a question`}
      mark={<AgentKey name={agent.name} letters={agent.letters} agentId={agent.id} state="operator" size={22} decorative />}
      actions={(
        <>
          <QuestionTimeLeft control={control} />
          <WaitingArrows {...control.requests} what="question" />
          <Button size="small" onClick={onOpen}>Answer</Button>
        </>
      )}
    >
      <span className="truncate text-heading">{control.question.question}</span>
    </BoxRow>
  );
}
