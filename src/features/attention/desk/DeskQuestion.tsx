import { useEffect, useLayoutEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { OwnAnswer, QuestionNotes, QuestionOptions, QuestionPlace, QuestionTimeLeft } from '@/features/questions/QuestionControls';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { questionStands, useQuestionControl, type QuestionControl } from '@/features/questions/useQuestionControl';
import { QUESTION_ATTRIBUTE } from '@/features/questions/useQuestionKeys';
import { isFresh } from '@/lib/freshPress';
import { isComposing } from '@/lib/isComposing';
import { cn } from '@/lib/utils';
import { questionNavKey } from '../itemCommands';
import { KeyHint } from '../KeyHint';
import { useExpandedKey, useHints, useItemCommands } from '../triage';
import { useDeskEnv } from './deskEnv';
import { largeType } from './deskWords';
import { ActionError } from './ItemButtons';
import { LeadHead } from './LeadItem';
import { idOf } from './ids';
import { RowFrame, RowKey } from './RowFrame';
import { ShowChat } from './ShowChat';

/** Where the keyboard starts in a question. */
const FIRST_ANSWER = '[role="radio"], [role="checkbox"], .ask-own-text';

interface QuestionProps {
  prompt: QuestionPrompt;
  /** Whose question it is. */
  agentId: string | undefined;
  /** The line is down: it can be read, and answered once the line is back. */
  held: boolean;
  /** Both go out after the time for Undo. */
  onAnswer: (prompt: QuestionPrompt) => void;
  onSkip: (prompt: QuestionPrompt) => void;
  /** Why the last answer or Skip did not go through. */
  error?: string;
  /** What a jump from the sentence at the top finds it by. */
  jump: string;
}

/** The chat a question came from: the one that asked for it, when a worker asks on its behalf. */
const chatKeyOf = (prompt: QuestionPrompt) => prompt.requesterSessionKey ?? prompt.sessionKey;

/** What the operator can do to a question, by its buttons and by the board's keys. */
function useQuestion({ prompt, held, onAnswer, onSkip }: QuestionProps) {
  const questions = useQuestionsContext();
  const { showChat, onOpen } = useDeskEnv();
  const control = useQuestionControl([prompt], { disabled: held || questions?.canResolve === false });
  const own = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const chat = chatKeyOf(prompt);

  const go = () => {
    if (!control || control.busy) return;
    if (control.mainLabel === 'Next' || control.missing > 0) control.next();
    // An own answer that is an option's number or name is turned into that pick first, and stands to be checked
    else if (!questions?.readTyped(prompt.id)) onAnswer(prompt);
  };
  const skip = () => { if (control && !control.busy) onSkip(prompt); };

  const command = (name: string): boolean => {
    if (name === 'primary') go();
    else if (name === 'reject') skip();
    else if (name === 'chat' && chat) showChat(chat);
    else if (name === 'open' && chat) onOpen({ type: 'session', key: chat });
    else return false;
    return true;
  };
  return { control, go, skip, own, chat, command };
}

interface BodyProps {
  control: QuestionControl;
  go: () => void;
  skip: () => void;
  own: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  chat: string | undefined;
  navKey: string;
  main: boolean;
  error?: string;
}

/** The options with the own answer as their last row, and the buttons. */
function QuestionBody({ control, go, skip, own, chat, navKey, main, error }: BodyProps) {
  const { compact } = useDeskEnv();
  const hints = useHints(navKey);
  const { question, prompt, at, busy, answered, mainLabel, missing } = control;
  // Another question of the same request came up by itself: the keyboard goes on in it
  const last = useRef(at);
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (last.current === at) return;
    last.current = at;
    if (!frame.current || document.activeElement !== document.body) return;
    frame.current.querySelector<HTMLElement>(FIRST_ANSWER)?.focus({ preventScroll: true });
  }, [at]);
  return (
    <div ref={frame} className="desk-question">
      <QuestionOptions
        key={`${prompt.id} ${at}`}
        control={control}
        print={main}
        stacked={compact}
        own={<OwnAnswer ref={own} control={control} number={question.options.length + 1} />}
      />
      <QuestionNotes control={control} />
      <div className="desk-lead-buttons">
        <Button
          variant={main ? 'main' : 'outline'}
          keycap={compact ? undefined : '⌘⏎'}
          title="Ctrl or ⌘ with Enter"
          disabled={busy || (mainLabel === 'Next' ? !answered : control.count === 1 && missing > 0)}
          onClick={go}
        >
          {mainLabel}
        </Button>
        {at > 0 && <Button disabled={busy} onClick={() => control.goTo(at - 1)}>Back</Button>}
        <Button disabled={busy} title={control.count > 1 ? 'Skips every question of this request' : undefined} onClick={skip}>
          Skip<KeyHint show={hints} k="x" />
        </Button>
        <ShowChat sessionKey={chat} />
      </div>
      {error && !control.error && <ActionError message={error} />}
    </div>
  );
}

/** Ctrl or Command with Enter goes on from anywhere in a question. The other keys are the board's. */
function onQuestionKey(go: () => void) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.defaultPrevented || isComposing(event)) return;
    event.preventDefault();
    if (!event.repeat && !isFresh(event.target as Element)) go();
  };
}

function whereOf(prompt: QuestionPrompt, chatOf: ReturnType<typeof useDeskEnv>['chatOf']): string | undefined {
  const chat = chatKeyOf(prompt);
  const names = chat ? chatOf(chat) : undefined;
  return names && !names.main ? `in ${names.title}` : undefined;
}

/** The question that waits longest, large, with its options and the one blue button of the page. */
export function LeadQuestion(props: QuestionProps) {
  const { prompt, agentId, jump, error } = props;
  const { person, chatOf } = useDeskEnv();
  const { control, command, ...rest } = useQuestion(props);
  const navKey = questionNavKey(prompt.id);
  useItemCommands(navKey, command);
  if (!control) return null;
  const agent = person(agentId);
  const { question } = control;
  return (
    <article
      data-testid="attention-question-card"
      data-nav-key={navKey}
      data-jump={jump}
      data-agent={agentId}
      aria-labelledby={idOf('asked', prompt.id)}
      aria-busy={control.busy || undefined}
      data-stands={questionStands(control)}
      className="desk-lead"
      onKeyDown={onQuestionKey(rest.go)}
      {...{ [QUESTION_ATTRIBUTE]: prompt.id }}
    >
      <LeadHead
        person={agent}
        state="operator"
        who={`${agent?.name ?? 'An agent'} asks`}
        where={whereOf(prompt, chatOf)}
        end={<><QuestionPlace control={control} /><QuestionTimeLeft control={control} /></>}
      />
      <h2 id={idOf('asked', prompt.id)} data-nav-head="" tabIndex={-1} className={cn('desk-lead-title', largeType(question.question))}>{question.question}</h2>
      {prompt.message && <p className="desk-lead-message">{prompt.message}</p>}
      <QuestionBody control={control} navKey={navKey} main error={error} {...rest} />
    </article>
  );
}

/** Another question that waits, as a row with Skip and Answer. It opens in place to its options. */
export function QuestionRow(props: QuestionProps & { onToggle: (key: string) => void }) {
  const { prompt, agentId, jump, error, onToggle } = props;
  const { person, chatOf, compact } = useDeskEnv();
  const { control, command, ...rest } = useQuestion(props);
  const navKey = questionNavKey(prompt.id);
  const open = useExpandedKey(navKey, false);
  const hints = useHints(navKey);
  const row = useRef<HTMLDivElement>(null);
  const answering = useRef(false);
  useEffect(() => {
    if (!open || !answering.current) return;
    answering.current = false;
    row.current?.querySelector<HTMLElement>(FIRST_ANSWER)?.focus();
  }, [open]);
  const toggle = () => onToggle(navKey);
  const answer = () => {
    answering.current = true;
    toggle();
  };
  useItemCommands(navKey, (name) => {
    if (name === 'toggle') toggle();
    else if (name === 'primary' && !open) answer();
    else return command(name);
    return true;
  });
  if (!control) return null;
  const agent = person(agentId);
  const where = whereOf(prompt, chatOf);
  return (
    <div ref={row} onKeyDown={open ? onQuestionKey(rest.go) : undefined} {...(open ? { [QUESTION_ATTRIBUTE]: prompt.id } : {})}>
      <RowFrame
        data-testid="attention-question-card"
        data-question-collapsed={open ? undefined : ''}
        data-nav-key={navKey}
        data-jump={jump}
        data-agent={agentId}
        data-stands={`${questionStands(control)} ${open ? 'open' : 'row'}`}
        data-nav-current={hints || undefined}
        mark={<RowKey person={agent} state="operator" />}
        open={open}
        onToggle={toggle}
        title={[`${agent?.name ?? 'An agent'} asks`, where].filter(Boolean).join(' ')}
        line={control.question.question}
        detailId={idOf('question', prompt.id)}
        controls={(
          <>
            <QuestionTimeLeft control={control} />
            {!compact && <WordButton disabled={control.busy} onClick={rest.skip}>Skip<KeyHint show={hints} k="x" /></WordButton>}
            <span className="desk-row-main">
              <Button size="row" aria-expanded={open} disabled={control.busy && !open} onClick={open ? toggle : answer}>
                {open ? 'Close' : 'Answer'}<KeyHint show={hints && !open} k="a" />
              </Button>
            </span>
          </>
        )}
        detail={(
          <>
            {prompt.message && <p>{prompt.message}</p>}
            {(control.count > 1 || control.question.question.length > 60) && <p className="text-heading"><QuestionPlace control={control} />{control.question.question}</p>}
            <QuestionBody control={control} navKey={navKey} main={false} error={error} {...rest} />
          </>
        )}
        under={!open && error && <div className="desk-row-under"><ActionError message={error} /></div>}
      />
    </div>
  );
}
