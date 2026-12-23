import { useId, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NumberKey, Option, OptionList } from '@/components/ui/Options';
import { TimeLeft } from '@/components/ui/TimeLeft';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useLeave } from '@/hooks/useLeave';
import { cn } from '@/lib/utils';
import './questions.css';
import { optionValue } from './questionModel';
import { SecretField } from './SecretField';
import { questionStands, type QuestionControl } from './useQuestionControl';
import { QUESTION_ATTRIBUTE, useQuestionKeys } from './useQuestionKeys';

interface Shown {
  control: QuestionControl;
}

/** "2 of 3" before a question, when its request has several. */
export function QuestionPlace({ control: { at, count } }: Shown) {
  return count > 1 ? <span className="ask-place type-mono">{at + 1} of {count}</span> : null;
}

/** What is left to answer it. A time that Nerve only assumed is not shown. */
export function QuestionTimeLeft({ control: { prompt }, className }: Shown & { className?: string }) {
  return <TimeLeft until={prompt.localExpiry ? undefined : prompt.expiresAtMs} className={className} />;
}

/** "1 of 2" with arrows, when several things wait in the same place. */
export function WaitingArrows({ at, count, show, what }: { at: number; count: number; show: (at: number) => void; what: string }) {
  if (count < 2) return null;
  return (
    <span className="ask-requests">
      <ToolButton icon={ChevronLeft} label={`Previous ${what}`} disabled={at === 0} onClick={() => show(at - 1)} />
      <span className="type-mono">{at + 1} of {count}</span>
      <ToolButton icon={ChevronRight} label={`Next ${what}`} disabled={at === count - 1} onClick={() => show(at + 1)} />
    </span>
  );
}

/** Back, and Skip for the whole request. */
export function QuestionWords({ control }: Shown) {
  return (
    <>
      {control.at > 0 && <WordButton disabled={control.busy} onClick={() => control.goTo(control.at - 1)}>Back</WordButton>}
      <WordButton
        disabled={control.busy}
        title={control.count > 1 ? 'Skips every question of this request' : undefined}
        onClick={control.skip}
      >
        Skip
      </WordButton>
    </>
  );
}

interface QuestionOptionsProps extends Shown {
  /** 50 high on the Desk and a task's page, 44 in the message box. */
  size?: 50 | 44;
  labelWidth?: number;
  /** The descriptions stand under the labels, for a narrow page. */
  stacked?: boolean;
  /** The hard shadow of the Desk's large question. */
  print?: boolean;
  /** A row of its own for the own answer, after the options. */
  own?: ReactNode;
  className?: string;
}

/** The options of the question on show, in one frame, with "Choose any that apply." above when they add up. */
export function QuestionOptions({ control, size = 50, labelWidth, stacked, print, own, className }: QuestionOptionsProps) {
  const { question, draft, busy, pick } = control;
  const multiple = Boolean(question.multiSelect);
  const list = useRef<HTMLDivElement>(null);
  const home = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { home.current = list.current?.closest<HTMLElement>(`[${QUESTION_ATTRIBUTE}]`) ?? null; }, []);
  // The options go with every step. The keys of the next question need the focus to stay in it.
  useLeave(list, () => { if (home.current?.isConnected) home.current.focus({ preventScroll: true }); });
  if (question.options.length === 0 && !own) return null;
  return (
    <div ref={list} className={cn('ask-options', className)}>
      {multiple && <p className="type-small">Choose any that apply.</p>}
      <OptionList label={question.question} multiple={multiple} size={size} labelWidth={labelWidth} stacked={stacked} print={print}>
        {question.options.map((option, index) => (
          <Option
            key={`${optionValue(option)}-${index}`}
            number={index < 9 ? index + 1 : undefined}
            label={option.label}
            description={option.description}
            recommended={option.recommended}
            picked={draft.selected.includes(optionValue(option))}
            disabled={busy}
            onClick={() => pick(index + 1)}
          />
        ))}
        {own}
      </OptionList>
    </div>
  );
}

/** What stands under the options: what to check, what is left, and why the last try was refused. */
export function QuestionNotes({ control, onDismiss, className }: Shown & { onDismiss?: () => void; className?: string }) {
  const { notice, error, at, count, missing, cut, writable } = control;
  const open = at === count - 1 && missing > 0 && count > 1;
  if (!notice && !error && !open && !cut) return null;
  return (
    <div className={cn('ask-notes', className)}>
      {notice && (
        <p role="status" className="type-small text-operator-text">
          <span>{notice}</span>
          {onDismiss && <ToolButton icon={X} label="Dismiss note" onClick={onDismiss} />}
        </p>
      )}
      {cut && (
        <p role="status" className="type-small text-operator-text">
          {writable ? 'Not connected. You can write on, and send your answer once the line is back.' : 'Not connected. You can answer once the line is back.'}
        </p>
      )}
      {open && <p className="type-small">{missing} still to answer</p>}
      {error && <p role="alert" className="type-small text-red-text">{error}</p>}
    </div>
  );
}

interface OwnAnswerProps extends Shown {
  ref?: Ref<HTMLInputElement | HTMLTextAreaElement>;
  /** Its number key: one more than the last option has. */
  number?: number;
}

const OWN = 'Or write your own answer';

/** The own answer as the last row of the options. Masked when the answer is private. */
export function OwnAnswer({ control, number, ref }: OwnAnswerProps) {
  const { question, draft, writable, write } = control;
  const words = question.options.length > 0 ? OWN : 'Write your answer';
  const shared = { className: 'ask-own-text', 'aria-label': question.options.length > 0 ? 'Your own answer' : 'Your answer', placeholder: words, disabled: !writable };
  return (
    <label className="option ask-own" data-alone={question.options.length === 0 ? '' : undefined}>
      {question.options.length > 0 && <NumberKey picked={draft.freeText.trim() !== ''}>{number && number < 10 ? number : ''}</NumberKey>}
      {question.isSecret
        ? <SecretField key={question.questionId} ref={ref as Ref<HTMLInputElement>} value={draft.freeText} onValue={write} {...shared} />
        : <textarea ref={ref as Ref<HTMLTextAreaElement>} rows={1} value={draft.freeText} onChange={(event) => write(event.target.value)} {...shared} />}
    </label>
  );
}

interface QuestionFormProps extends Shown, Pick<QuestionOptionsProps, 'size' | 'labelWidth' | 'stacked' | 'print'> {
  /** Draws the question and the agent's message above the options. Leave it out where the page says them itself. */
  children?: ReactNode;
  /** More buttons after Skip, such as Show the chat. */
  actions?: ReactNode;
  /** The one blue button of the page. False where something else is. */
  main?: boolean;
  /** The keys 1 to 9 work wherever the focus is. One question on a page may have that. */
  everywhere?: boolean;
  /** Somebody else has the keys: the Desk's own board keys. */
  keys?: boolean;
  className?: string;
}

/** A question to answer in a page of its own: options, own answer, Submit answer, Back and Skip. */
export function QuestionForm({
  control, size = 50, labelWidth, stacked, print, children, actions, main = true, everywhere = false, keys = true, className,
}: QuestionFormProps) {
  const root = useRef<HTMLElement>(null);
  const own = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const name = useId();
  useQuestionKeys(root, control, { everywhere, enabled: keys, onOwn: () => own.current?.focus() });
  const { prompt, question, at, busy, answered } = control;
  const last = control.mainLabel === 'Submit answer';
  useLayoutEffect(() => {
    // Next waits for an answer again, and a button that rests has no keys
    if (root.current?.contains(document.activeElement) && document.activeElement?.matches(':disabled')) root.current.focus({ preventScroll: true });
  }, [prompt.id, at]);
  return (
    <section
      ref={root}
      tabIndex={-1}
      aria-label={children ? undefined : question.question}
      aria-labelledby={children ? name : undefined}
      aria-busy={busy || undefined}
      data-stands={questionStands(control)}
      className={cn('ask-form', className)}
      {...{ [QUESTION_ATTRIBUTE]: prompt.id }}
    >
      {children && <div id={name}>{children}</div>}
      <QuestionOptions
        key={`${prompt.id} ${at}`}
        control={control}
        size={size}
        labelWidth={labelWidth}
        stacked={stacked}
        print={print}
        own={<OwnAnswer ref={own} control={control} number={question.options.length + 1} />}
      />
      <QuestionNotes control={control} />
      <div className="ask-actions">
        <Button
          variant={main ? 'main' : 'outline'}
          keycap={everywhere ? '⌘⏎' : undefined}
          title="Ctrl or ⌘ with Enter"
          disabled={busy || (!last && !answered) || (last && control.count === 1 && !answered)}
          onClick={() => control.next()}
        >
          {control.mainLabel}
        </Button>
        {at > 0 && <Button disabled={busy} onClick={() => control.goTo(at - 1)}>Back</Button>}
        <Button disabled={busy} title={control.count > 1 ? 'Skips every question of this request' : undefined} onClick={control.skip}>Skip</Button>
        {actions}
      </div>
    </section>
  );
}
