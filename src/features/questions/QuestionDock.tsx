/**
 * The question dock: an agent's `ask_user` prompt, docked above the composer of
 * its session. One question at a time with a stepper, option buttons (single or
 * multi select), a free-text "Other" answer, then Submit or Skip.
 *
 * The dock waits on the operator, so it carries the operator's light: a lit
 * Cantaloupe pane in the gutter and a warm edge (see DESIGN.md, The Light
 * Temperature Rule). A chosen option lights its own small pane.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { nameHueStyle } from '@/lib/agentColors';
import {
  canSubmitPrompt,
  firstUnansweredIndex,
  formatRemaining,
  isQuestionAnswered,
  optionValue,
  type PromptDrafts,
  type QuestionItem,
  type QuestionPrompt,
} from './questionModel';

export interface QuestionDockProps {
  /** Pending prompts for the open session, oldest first. */
  prompts: QuestionPrompt[];
  selectedId?: string;
  onSelectRequest?: (id: string) => void;
  drafts: Record<string, PromptDrafts>;
  steps: Record<string, number>;
  submitting: Record<string, boolean>;
  errors: Record<string, string | null>;
  notices: Record<string, string | null>;
  onToggleOption: (promptId: string, questionId: string, value: string) => void;
  onFreeText: (promptId: string, questionId: string, text: string) => void;
  onStep: (promptId: string, step: number) => void;
  onSubmit: (promptId: string) => void;
  onSkip: (promptId: string) => void;
  onDismissNotice?: (promptId: string) => void;
  agentName?: string;
  agentHue?: string;
  disabled?: boolean;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/** Remaining time, ticking once a second while the dock is open. */
function useRemaining(expiresAtMs: number | undefined, now: () => number): number | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (expiresAtMs === undefined) return;
    const iv = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(iv);
  }, [expiresAtMs]);
  return expiresAtMs === undefined ? null : Math.max(0, expiresAtMs - now());
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent || '');

export function QuestionDock({
  prompts,
  selectedId,
  onSelectRequest,
  drafts,
  steps,
  submitting,
  errors,
  notices,
  onToggleOption,
  onFreeText,
  onStep,
  onSubmit,
  onSkip,
  onDismissNotice,
  agentName = 'Agent',
  agentHue,
  disabled = false,
  now = Date.now,
}: QuestionDockProps) {
  const [localId, setLocalId] = useState<string>();
  const sectionRef = useRef<HTMLElement>(null);
  const otherRef = useRef<HTMLTextAreaElement>(null);
  const idBase = useId();

  const index = Math.max(0, prompts.findIndex((p) => p.id === (selectedId ?? localId)));
  const selectRequest = (at: number) => {
    const id = prompts[at]?.id;
    if (id) (onSelectRequest ?? setLocalId)(id);
  };
  const prompt = prompts[index] as QuestionPrompt | undefined;
  const remaining = useRemaining(prompt?.expiresAtMs, now);

  // A new prompt takes the dock open and, when the operator is not already typing
  // somewhere, the keyboard focus (without scrolling the transcript).
  const promptId = prompt?.id;
  const seenRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!promptId || seenRef.current.has(promptId)) return;
    seenRef.current.add(promptId);
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active || active === document.body) sectionRef.current?.focus({ preventScroll: true });
  }, [promptId]);

  // Collapsing holds for the prompt (and note) it was collapsed on: a new prompt, or a message
  // routed in from the composer, opens the dock again.
  const notice = promptId ? notices[promptId] : null;
  const collapseKey = `${promptId ?? ''}|${notice ?? ''}`;
  const [collapsedKey, setCollapsedKey] = useState<string | null>(null);
  const collapsed = collapsedKey === collapseKey;
  const setCollapsed = useCallback((value: boolean) => setCollapsedKey(value ? collapseKey : null), [collapseKey]);

  const promptDrafts = prompt ? drafts[prompt.id] : undefined;
  const step = prompt ? Math.min(steps[prompt.id] ?? 0, prompt.questions.length - 1) : 0;
  const question = prompt?.questions[step];
  const draft = question ? promptDrafts?.[question.questionId] : undefined;
  const busy = disabled || Boolean(prompt && submitting[prompt.id]);
  const isLast = prompt ? step === prompt.questions.length - 1 : true;
  const ready = prompt ? canSubmitPrompt(prompt, promptDrafts) : false;
  const answeredHere = question ? isQuestionAnswered(question, draft) : false;

  // The answer box fits its text however the text got there: typed here, moved in from the
  // composer, or kept from an earlier visit to this question.
  const freeText = draft?.freeText ?? '';
  const questionId = question?.questionId;
  useLayoutEffect(() => {
    const el = otherRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [freeText, questionId, promptId, collapsed]);

  const goNext = useCallback(() => {
    if (!prompt || !question || busy) return;
    if (!isLast) {
      if (answeredHere) onStep(prompt.id, step + 1);
      return;
    }
    if (ready) {
      onSubmit(prompt.id);
      return;
    }
    const missing = firstUnansweredIndex(prompt, promptDrafts);
    if (missing >= 0) onStep(prompt.id, missing);
  }, [prompt, question, busy, isLast, answeredHere, ready, onStep, onSubmit, step, promptDrafts]);

  const choose = useCallback((q: QuestionItem, value: string) => {
    if (!prompt || busy) return;
    const wasChosen = promptDrafts?.[q.questionId]?.selected.includes(value);
    onToggleOption(prompt.id, q.questionId, value);
    // A single choice moves on to the next question, as a form would.
    if (!q.multiSelect && !wasChosen && step < prompt.questions.length - 1) onStep(prompt.id, step + 1);
  }, [prompt, busy, promptDrafts, onToggleOption, onStep, step]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLElement>) => {
    if (!prompt || !question || e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    const inField = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      goNext();
      return;
    }
    // Escape collapses the dock from anywhere in it, its text fields included; the typed
    // answer stays in its draft.
    if (e.key === 'Escape') {
      e.preventDefault();
      setCollapsed(true);
      return;
    }
    if (inField || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^[1-9]$/u.test(e.key)) {
      const option = question.options[Number(e.key) - 1];
      if (option) {
        e.preventDefault();
        choose(question, optionValue(option));
      }
    }
  }, [prompt, question, goNext, choose, setCollapsed]);

  if (!prompt || !question) return null;

  const agentLabel = (
    <span className={cn('font-display font-semibold text-foreground', agentHue && 'name-hued')} style={nameHueStyle(agentHue)}>
      {agentName}
    </span>
  );
  const remainingText = remaining !== null ? `${formatRemaining(remaining)} left` : null;
  const requestNav = prompts.length > 1 && (
    <span className="inline-flex shrink-0 items-center">
      <button
        type="button"
        className="shell-icon-button max-sm:min-h-[44px] max-sm:min-w-[44px]"
        aria-label="Previous question request"
        disabled={index === 0}
        onClick={() => selectRequest(index - 1)}
      >
        <ChevronLeft size={14} aria-hidden="true" />
      </button>
      <span className="font-mono text-[0.8rem] tabular text-muted-foreground">{index + 1} of {prompts.length}</span>
      <button
        type="button"
        className="shell-icon-button max-sm:min-h-[44px] max-sm:min-w-[44px]"
        aria-label="Next question request"
        disabled={index === prompts.length - 1}
        onClick={() => selectRequest(index + 1)}
      >
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </span>
  );

  // Collapsed: one slim row keeps the question in sight and the composer free.
  if (collapsed) {
    return (
      <div className="nerve-question-band shrink-0 px-3 pt-1.5 sm:px-6">
        <div className="relative pl-6">
          <div className="nerve-question-dock relative flex min-h-[var(--row-unit)] items-center gap-2 rounded-[4px] px-3 py-1 text-[0.867rem]">
            <Pane state="operator" size="sm" className="nerve-question-pane" label="Waiting on you" />
            <span className="shrink-0">{agentLabel}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{question.question}</span>
            {requestNav}
            <Button size="row" variant="outline" className="max-sm:min-h-[44px] max-sm:min-w-[44px]" onClick={() => setCollapsed(false)} aria-label="Open the question">
              <ChevronUp aria-hidden="true" />
              Answer
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const headingId = `${idBase}-heading`;
  const otherId = `${idBase}-other`;
  const multi = Boolean(question.multiSelect);
  const unansweredCount = prompt.questions.filter((q) => !isQuestionAnswered(q, promptDrafts?.[q.questionId])).length;
  const error = errors[prompt.id];
  const primaryLabel = isLast
    ? (submitting[prompt.id] ? 'Submitting' : 'Submit')
    : 'Next';
  const primaryDisabled = busy || (!isLast && !answeredHere);

  return (
    <div className="nerve-question-band shrink-0 px-3 pt-1.5 sm:px-6">
      <div className="relative pl-6">
        <section
          ref={sectionRef}
          tabIndex={-1}
          aria-labelledby={headingId}
          aria-busy={busy || undefined}
          // Escape inside the dock collapses it and never reaches the global shortcut that
          // aborts the agent's run.
          data-owns-escape=""
          onKeyDown={handleKeyDown}
          className="nerve-question-dock relative flex max-h-[45vh] flex-col rounded-[4px] outline-none sm:max-h-[min(60vh,32rem)]"
        >
          <Pane state="operator" size="sm" className="nerve-question-pane" label="Waiting on you" />

          {/* Keep the gutter pane outside the mobile scroll container so negative left positioning is never clipped. */}
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto sm:overflow-y-visible">
          {/* Header: who asks, the stepper, the time left */}
          <div className="flex min-h-[var(--row-unit)] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1 text-[0.867rem]">
            <span className="shrink-0">{agentLabel} <span className="text-muted-foreground">asks you</span></span>
            {prompt.questions.length > 1 && (
              <nav aria-label="Questions" className="order-last -mx-1 flex w-full min-w-0 basis-full items-center gap-1 overflow-x-auto pb-0.5 sm:order-none sm:mx-0 sm:w-auto sm:flex-1 sm:basis-0 sm:pb-0">
                {prompt.questions.map((q, i) => {
                  const done = isQuestionAnswered(q, promptDrafts?.[q.questionId]);
                  return (
                    <button
                      key={q.questionId}
                      type="button"
                      className="shell-chip nerve-question-step max-sm:min-h-[44px]! max-sm:min-w-[44px]!"
                      data-active={i === step}
                      aria-current={i === step ? 'step' : undefined}
                      aria-label={`Question ${i + 1}${q.header ? `: ${q.header}` : ''}${done ? ', answered' : ''}`}
                      onClick={() => onStep(prompt.id, i)}
                    >
                      <Pane state={done ? 'operator' : 'off'} size="sm" />
                      <span className="truncate">{q.header || `Question ${i + 1}`}</span>
                    </button>
                  );
                })}
              </nav>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {remainingText && (
                <span className="font-mono text-[0.8rem] tabular text-muted-foreground" title="Time left to answer">{remainingText}</span>
              )}
              {requestNav}
              <button
                type="button"
                className="shell-icon-button max-sm:min-h-[44px] max-sm:min-w-[44px]"
                aria-label="Collapse the question"
                title="Collapse (Esc)"
                onClick={() => setCollapsed(true)}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            </span>
          </div>

          {/* The question */}
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2 pt-2.5">
            {prompt.requesterSessionKey && <p className="break-all text-xs text-muted-foreground">From {prompt.sessionKey}</p>}
            {prompt.message && <p className="mb-2 whitespace-pre-wrap break-words text-sm">{prompt.message}</p>}
            <h2 id={headingId} className="text-[1rem] font-semibold leading-[1.45] text-foreground">
              {prompt.questions.length > 1 && (
                <span className="mr-2 font-mono text-[0.8rem] font-normal tabular text-muted-foreground">{step + 1} of {prompt.questions.length}</span>
              )}
              {question.question}
            </h2>
            {multi && <p className="mt-0.5 text-[0.8rem] text-muted-foreground">Choose any that apply.</p>}

            {question.options.length > 0 && (
              <div
                role={multi ? 'group' : 'radiogroup'}
                aria-labelledby={headingId}
                className="mt-2 flex flex-col gap-1"
              >
                {question.options.map((option, i) => {
                  const value = optionValue(option);
                  const chosen = Boolean(draft?.selected.includes(value));
                  return (
                    <button
                      key={`${value}-${i}`}
                      type="button"
                      role={multi ? 'checkbox' : 'radio'}
                      aria-checked={chosen}
                      disabled={busy}
                      onClick={() => choose(question, value)}
                      className="nerve-question-option flex min-h-[44px] w-full items-start gap-2.5 rounded-[3px] px-2.5 py-1.5 text-left transition-colors duration-[120ms] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[var(--row-unit)]"
                    >
                      <Pane state={chosen ? 'operator' : 'off'} size="sm" className="mt-[0.3rem] shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-[0.867rem] font-medium text-foreground">{option.label}</span>
                          {option.recommended && <span className="cockpit-badge" data-tone="primary">Recommended</span>}
                        </span>
                        {option.description && (
                          <span className="text-[0.8rem] leading-[1.45] text-muted-foreground">{option.description}</span>
                        )}
                      </span>
                      {i < 9 && <kbd className="cockpit-kbd mt-0.5 shrink-0 [@media(pointer:coarse)]:hidden">{i + 1}</kbd>}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Free text is always allowed */}
            <div className="mt-2">
              <label htmlFor={otherId} className="mb-1 block text-[0.8rem] font-semibold text-muted-foreground">
                {question.options.length > 0 ? 'Other' : 'Your answer'}
              </label>
              {question.isSecret ? (
                <input
                  id={otherId}
                  type="password"
                  autoComplete="off"
                  value={draft?.freeText ?? ''}
                  disabled={busy}
                  onChange={(e) => onFreeText(prompt.id, question.questionId, e.target.value)}
                  className="nerve-question-other min-h-[44px] w-full rounded-[3px] border border-input bg-background px-2.5 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring sm:h-8 sm:min-h-0 sm:text-[0.867rem]"
                />
              ) : (
                <textarea
                  id={otherId}
                  ref={otherRef}
                  rows={1}
                  value={draft?.freeText ?? ''}
                  disabled={busy}
                  placeholder={question.options.length > 0 ? 'Or write your own answer' : 'Write your answer'}
                  aria-describedby={`${otherId}-hint`}
                  onChange={(e) => onFreeText(prompt.id, question.questionId, e.target.value)}
                  className="nerve-question-other block min-h-[44px] w-full resize-none rounded-[3px] border border-input bg-background px-2.5 py-2 text-base leading-[1.45] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring sm:min-h-[2.133rem] sm:py-1.5 sm:text-[0.867rem]"
                />
              )}
              <span id={`${otherId}-hint`} className="sr-only">
                {`Enter adds a line. ${isMac ? 'Command' : 'Control'} Enter continues.`}
              </span>
            </div>

            {notice && (
              <div className="mt-2 flex items-start gap-2 text-[0.8rem] text-operator-text" role="status">
                <span className="min-w-0 flex-1">{notice}</span>
                {onDismissNotice && (
                  <button type="button" className="shell-icon-button -my-1" aria-label="Dismiss note" onClick={() => onDismissNotice(prompt.id)}>
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            {error && (
              <div className="mt-2 flex items-start gap-2 text-[0.8rem] text-destructive" role="alert">
                <Pane state="error" size="sm" className="mt-[0.25rem] shrink-0" />
                <span className="min-w-0 flex-1">{error}</span>
              </div>
            )}
          </div>

          {/* Actions */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-3 py-1.5">
            <Button
              size="row"
              variant="quiet"
              disabled={busy}
              onClick={() => onSkip(prompt.id)}
              title="Decline every question in this request"
              className="max-sm:min-h-[44px] max-sm:min-w-[44px]"
            >
              Skip
            </Button>
            <span className="min-w-0 flex-1 truncate text-[0.8rem] text-muted-foreground [@media(pointer:coarse)]:hidden">
              {question.options.length > 0 && (
                <>
                  <kbd className="cockpit-kbd">1</kbd>–<kbd className="cockpit-kbd">{Math.min(9, question.options.length)}</kbd> choose
                  <span className="mx-2" aria-hidden="true" />
                </>
              )}
              <kbd className="cockpit-kbd">{isMac ? '⌘' : 'Ctrl'} Enter</kbd> {isLast ? 'submit' : 'next'}
            </span>
            {isLast && unansweredCount > 0 && (
              <span className="text-[0.8rem] text-muted-foreground">{unansweredCount} still to answer</span>
            )}
            <span className="ml-auto flex items-center gap-2">
              {step > 0 && (
                <Button size="row" variant="outline" disabled={busy} onClick={() => onStep(prompt.id, step - 1)} className="max-sm:min-h-[44px] max-sm:min-w-[44px]">
                  Back
                </Button>
              )}
              <Button
                variant="main"
                size="row"
                disabled={primaryDisabled}
                onClick={goNext}
                className="font-semibold max-sm:min-h-[44px] max-sm:min-w-[44px]"
              >
                {primaryLabel}
              </Button>
            </span>
          </div>
          </div>
        </section>
      </div>
    </div>
  );
}
