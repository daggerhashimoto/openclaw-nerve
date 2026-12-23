/**
 * Inline `ask_user` prompt card for the Attention Switchboard.
 *
 * Renders a pending QuestionPrompt from QuestionsContext directly inside Needs you:
 * - Carries the warm Operator plate and the screen's single warm filled button when `warmPrimary`
 *   is true; renders as a quiet outline-action card when another item holds #1.
 * - Supports multi-question steppers, single/multi-select options with Recommended badges and
 *   1–9 keyboard shortcuts, free-text "Other", Skip, and Open chat. The board offers no Later on
 *   a question: it expires (15 minutes by default) before the shortest Later time comes.
 */

import { memo, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import {
  canSubmitPrompt,
  firstUnansweredIndex,
  formatRemaining,
  isQuestionAnswered,
  optionValue,
  type QuestionItem,
  type QuestionPrompt,
} from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import { nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { OUTLINE_BUTTON, PRIMARY_BUTTON, TEXT_BUTTON, variantClass } from './actionStyles';
import { WhatHappened } from './AttentionCard';
import { KeyHint } from './KeyHint';
import { questionNavKey } from './itemCommands';
import { LaterMenu, type LaterControl } from './LaterMenu';
import { useHints, useItemCommands } from './triage';
import type { OpenTarget } from './types';
import type { ThreadSummary } from './useAttentionSummaries';
import { hasBlockingOverlay, isTypingTarget } from './useBoardKeys';

const isMac =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent || '');

function formatExpiry(expiresAtMs: number): string {
  return `${formatRemaining(Math.max(0, expiresAtMs - Date.now()))} left`;
}

/** Leaf countdown that updates its own text node every second while visible without re-rendering the card. */
const ExpiryCountdown = memo(function ExpiryCountdown({
  expiresAtMs,
  className,
}: {
  expiresAtMs: number;
  className?: string;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const update = () => {
      if (spanRef.current) spanRef.current.textContent = formatExpiry(expiresAtMs);
    };
    const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    let iv: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (iv !== null) {
        clearInterval(iv);
        iv = null;
      }
    };
    const start = () => {
      if (iv !== null) return;
      update();
      iv = setInterval(update, 1000);
    };
    if (isVisible()) start();
    const onVisibility = () => {
      if (isVisible()) start();
      else stop();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [expiresAtMs]);

  return (
    <span ref={spanRef} className={className}>
      {formatExpiry(expiresAtMs)}
    </span>
  );
});

export interface AttentionQuestionCardProps {
  prompt: QuestionPrompt;
  questionsApi: QuestionsApi;
  /** The line is down: the question can be read, and answered once it is back. */
  held?: boolean;
  agentName: string;
  hue?: string;
  now: number;
  compact: boolean;
  /** True when this card sits first in Needs you and owns the screen's one warm filled button. */
  warmPrimary: boolean;
  summary?: ThreadSummary;
  summaryAwaited?: boolean;
  later?: LaterControl;
  /** Skips the question; the board sends it after its Undo window. Without it, Skip goes out at once. */
  onSkip?: () => void;
  onOpen: (target: OpenTarget) => void;
  /**
   * Phones, with more than one thing waiting: the thread's story folds behind Details on the
   * lead, so the rest of the board stays in sight under it.
   */
  folded?: boolean;
  /** The `source:sourceId` of a chat ask this card is the row for; the since line jumps by it. */
  jumpId?: string;
}

export const AttentionQuestionCard = memo(function AttentionQuestionCard({
  prompt,
  questionsApi,
  held = false,
  agentName,
  hue,
  now,
  compact,
  warmPrimary,
  summary,
  summaryAwaited = false,
  later,
  onSkip,
  onOpen,
  folded = false,
  jumpId,
}: AttentionQuestionCardProps) {
  const idBase = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  // On phones a question that is not the lead waits as one line with Answer, like the rows around it.
  const [answering, setAnswering] = useState(false);
  // Answer goes away as the card opens, so the focus moves on to the question it opened.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusOpened = useRef(false);
  useEffect(() => {
    if (!answering || !focusOpened.current) return;
    focusOpened.current = false;
    headingRef.current?.focus();
  }, [answering]);
  const skip = () => {
    if (onSkip) onSkip();
    else void questionsApi.skip(prompt.id);
  };
  const navKey = questionNavKey(prompt.id);
  const hints = useHints(navKey) && !compact;

  const { state } = questionsApi;
  const promptDrafts = state.drafts[prompt.id];
  const chatKey = prompt.requesterSessionKey ?? prompt.sessionKey;
  const context = prompt.message && <span className="mb-1 block max-h-32 overflow-auto whitespace-pre-wrap break-words text-sm font-normal">{prompt.message}</span>;
  const step = Math.min(state.steps[prompt.id] ?? 0, Math.max(0, prompt.questions.length - 1));
  const question = prompt.questions[step];
  const draft = question ? promptDrafts?.[question.questionId] : undefined;
  const submitting = Boolean(state.submitting[prompt.id]);
  const waits = submitting || held;
  const error = state.errors[prompt.id];
  const notice = state.notices[prompt.id];

  const isLast = step === prompt.questions.length - 1;
  const ready = canSubmitPrompt(prompt, promptDrafts);
  const answeredHere = question ? isQuestionAnswered(question, draft) : false;

  const goNext = useCallback(() => {
    if (!question || waits) return;
    if (!isLast) {
      if (answeredHere) questionsApi.setStep(prompt.id, step + 1);
      return;
    }
    if (ready) {
      void questionsApi.submit(prompt.id);
      return;
    }
    const missing = firstUnansweredIndex(prompt, promptDrafts);
    if (missing >= 0) questionsApi.setStep(prompt.id, missing);
  }, [question, waits, isLast, answeredHere, ready, questionsApi, prompt, step, promptDrafts]);

  const choose = useCallback(
    (q: QuestionItem, value: string) => {
      if (waits) return;
      const wasChosen = promptDrafts?.[q.questionId]?.selected.includes(value);
      questionsApi.toggleOption(prompt.id, q.questionId, value);
      if (!q.multiSelect && !wasChosen && step < prompt.questions.length - 1) {
        questionsApi.setStep(prompt.id, step + 1);
      }
    },
    [waits, promptDrafts, questionsApi, prompt.id, prompt.questions.length, step],
  );

  useItemCommands(navKey, (command) => {
    if (command === 'primary') {
      goNext();
      return true;
    }
    if (command === 'reject') {
      skip();
      return true;
    }
    if (command === 'open' && chatKey) {
      onOpen({ type: 'session', key: chatKey });
      return true;
    }
    if (command === 'later' && later) {
      later.setOpen(true);
      return true;
    }
    return false;
  });

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (e.defaultPrevented || !question || e.nativeEvent.isComposing) return;
      const target = e.target instanceof Element ? e.target : null;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        goNext();
        return;
      }
      if (
        isTypingTarget(target) ||
        isTypingTarget(document.activeElement) ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        e.repeat ||
        hasBlockingOverlay()
      ) {
        return;
      }
      if (/^[1-9]$/u.test(e.key)) {
        const option = question.options[Number(e.key) - 1];
        if (option) {
          e.preventDefault();
          choose(question, optionValue(option));
        }
      }
    },
    [question, goNext, choose],
  );

  if (!question) return null;

  const headingId = `${idBase}-heading`;
  const otherId = `${idBase}-other`;
  const multi = Boolean(question.multiSelect);
  const age = timeAgo(prompt.createdAtMs, now);
  const ageWords = age === 'now' ? 'just now' : age;
  const unansweredCount = prompt.questions.filter(
    (q) => !isQuestionAnswered(q, promptDrafts?.[q.questionId]),
  ).length;
  // Beside Submit, only a prompt of several questions says how many are open, in the Chat dock's words.
  const stillToAnswer =
    isLast && prompt.questions.length > 1 && unansweredCount > 0 ? `${unansweredCount} still to answer` : null;
  const primaryDisabled = waits || (!isLast && !answeredHere);
  const primaryLabel = isLast ? (submitting ? 'Submitting' : 'Submit') : 'Next';
  const whenNode =
    prompt.expiresAtMs !== undefined ? <ExpiryCountdown expiresAtMs={prompt.expiresAtMs} /> : ageWords;
  const stepWords = prompt.questions.length > 1 ? ` · ${step + 1} of ${prompt.questions.length}` : '';
  const nameEl = (size: string) => (
    <span
      className={cn('shrink-0 font-display font-semibold', size, hue ? 'name-hued' : 'text-foreground')}
      style={nameHueStyle(hue)}
    >
      {agentName}
    </span>
  );
  const openChatButton = chatKey && (
    <button
      type="button"
      onClick={() => onOpen({ type: 'session', key: chatKey! })}
      className={cn(TEXT_BUTTON, compact ? 'inline-flex min-h-[2.933rem] shrink-0 items-center text-[0.867rem]' : 'text-[0.8rem]')}
    >
      Open chat
      <KeyHint show={hints} k="o" />
    </button>
  );

  // A single-select question is a radio group: one Tab stop (the chosen option, else the first), and
  // the arrows move the choice without stepping on to the next question, as Enter or a click does.
  const anyChosen = Boolean(draft?.selected.length);
  const optionArrows = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (multi || waits) return;
    const by = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return;
    event.preventDefault();
    const count = question.options.length;
    const next = (idx + by + count) % count;
    const value = optionValue(question.options[next]);
    if (!draft?.selected.includes(value)) questionsApi.toggleOption(prompt.id, question.questionId, value);
    event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  };

  const optionsBlock = question.options.length > 0 && (
    <div
      role={multi ? 'group' : 'radiogroup'}
      aria-labelledby={headingId}
      className="plate flex flex-col divide-y divide-border overflow-hidden"
    >
      {question.options.map((option, idx) => {
        const value = optionValue(option);
        const chosen = Boolean(draft?.selected.includes(value));
        return (
          <button
            key={`${value}-${idx}`}
            type="button"
            role={multi ? 'checkbox' : 'radio'}
            aria-checked={chosen}
            tabIndex={multi ? undefined : chosen || (!anyChosen && idx === 0) ? 0 : -1}
            disabled={waits}
            onClick={() => choose(question, value)}
            onKeyDown={(event) => optionArrows(event, idx)}
            className={cn(
              'flex w-full cursor-pointer items-start gap-2.5 bg-card/55 px-3 py-2 text-left transition-colors duration-[120ms] ease-[var(--switch-ease)] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50',
              chosen && 'bg-raised',
              compact ? 'min-h-[2.933rem]' : 'min-h-[var(--row-unit)]',
            )}
          >
            <Pane state={chosen ? 'operator' : 'off'} size="sm" className="mt-[0.3rem] shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-[0.867rem] font-medium text-foreground">{option.label}</span>
                {option.recommended && (
                  <span className="cockpit-badge" data-tone="primary">
                    Recommended
                  </span>
                )}
              </span>
              {option.description && (
                <span className="text-[0.8rem] leading-[1.45] text-muted-foreground">
                  {option.description}
                </span>
              )}
            </span>
            {idx < 9 && !compact && (
              <kbd className="cockpit-kbd mt-0.5 shrink-0 [@media(pointer:coarse)]:hidden">
                {idx + 1}
              </kbd>
            )}
          </button>
        );
      })}
    </div>
  );
  const answerBlock = (
    <div>
      <label htmlFor={otherId} className="sr-only">
        {question.options.length > 0 ? 'Other answer' : 'Your answer'}
      </label>
      {question.isSecret ? (
        <input
          id={otherId}
          type="password"
          autoComplete="off"
          value={draft?.freeText ?? ''}
          disabled={waits}
          placeholder="Enter secret value…"
          onChange={(e) => questionsApi.setFreeText(prompt.id, question.questionId, e.target.value)}
          className="nerve-question-other min-h-[2.933rem] h-[2.933rem] w-full rounded-[3px] border border-input bg-background px-2.5 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring sm:min-h-8 sm:h-8 sm:text-[0.867rem]"
        />
      ) : (
        <textarea
          id={otherId}
          rows={1}
          value={draft?.freeText ?? ''}
          disabled={waits}
          placeholder={
            question.options.length > 0 ? 'Or write your own answer…' : 'Write your answer…'
          }
          onChange={(e) => {
            questionsApi.setFreeText(prompt.id, question.questionId, e.target.value);
            const el = e.currentTarget;
            el.style.height = 'auto';
            el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
          }}
          className="nerve-question-other block min-h-[2.933rem] w-full resize-none rounded-[3px] border border-input bg-background px-2.5 py-2 text-base leading-[1.45] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring sm:min-h-[2.133rem] sm:py-1.5 sm:text-[0.867rem]"
        />
      )}
    </div>
  );
  const noticeBlock = (
    <>
      {notice && (
        <div className="flex items-start gap-2 text-[0.8rem] text-operator-text" role="status">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            type="button"
            className="shell-icon-button -my-1"
            aria-label="Dismiss note"
            onClick={() => questionsApi.dismissNotice(prompt.id)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 text-[0.8rem] text-destructive" role="alert">
          <Pane state="error" size="sm" className="mt-[0.25rem] shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      )}
    </>
  );

  // Phones: a question that is not the lead is one card with its agent, the question and Answer,
  // like the rows around it; Answer opens the whole card in place.
  if (compact && !warmPrimary && !answering) {
    return (
      <article
        data-testid="attention-question-card"
        data-nav-key={navKey}
        data-question-collapsed=""
        data-jump={jumpId}
        data-agent={prompt.agentId}
        data-tone="waiting"
        aria-labelledby={headingId}
        className="attention-card flex min-w-0 items-center gap-3 py-2.5 pl-3 pr-2.5"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.8rem] leading-snug text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Pane state="operator" size="sm" label="Waiting on you" className="shrink-0" />
              {nameEl('text-[0.867rem]')}
            </span>
            <span className="min-w-0 break-words">asks you · {whenNode}{stepWords}</span>
          </div>
          {context}
          <h3 id={headingId} className="m-0 line-clamp-2 text-[1rem] font-medium leading-snug text-foreground">
            {question.question}
          </h3>
        </div>
        <button
          type="button"
          data-nav-head=""
          aria-expanded={false}
          onClick={() => {
            focusOpened.current = true;
            setAnswering(true);
          }}
          className={cn(OUTLINE_BUTTON, 'min-h-[44px] shrink-0')}
        >
          Answer
        </button>
      </article>
    );
  }

  if (compact) {
    // Phones: the lead question. Who asks and when, the question in the serif, its story folded
    // behind Details while more waits, the options, and Submit at full thumb height.
    const hasSummary = Boolean(summary?.text || (summaryAwaited && (!summary || summary.status === 'pending')));
    const showSummary = step === 0 && hasSummary && (!folded || detailsOpen);
    const detailId = `${idBase}-details`;
    return (
      <article
        data-testid="attention-question-card"
        data-nav-key={navKey}
        data-jump={jumpId}
        data-agent={prompt.agentId}
        data-tone={warmPrimary ? undefined : 'waiting'}
        aria-labelledby={headingId}
        aria-busy={submitting || undefined}
        onKeyDown={handleKeyDown}
        className={cn(
          'flex min-w-0 flex-col gap-2.5 px-3.5 pb-3.5 pt-2 outline-none',
          warmPrimary ? 'plate plate-operator' : 'attention-card',
        )}
      >
        <div className="flex min-w-0 items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 leading-snug">
            <span className="inline-flex min-w-0 items-center gap-2">
              <Pane state="operator" label="Waiting on you" className="shrink-0" />
              {nameEl('text-[1rem]')}
            </span>
            <span className="min-w-0 break-words text-[0.867rem] text-muted-foreground">
              asks you · {whenNode}{stepWords}
            </span>
          </div>
          {folded && hasSummary && step === 0 ? (
            <button
              type="button"
              aria-expanded={detailsOpen}
              aria-controls={detailId}
              onClick={() => setDetailsOpen((value) => !value)}
              className={cn(TEXT_BUTTON, 'inline-flex min-h-[2.933rem] min-w-[2.933rem] shrink-0 items-center justify-center text-[0.867rem]')}
            >
              {detailsOpen ? 'Hide details' : 'Details'}
            </button>
          ) : (
            openChatButton
          )}
        </div>

        {prompt.questions.length > 1 && (
          <nav aria-label="Questions" className="flex flex-wrap items-center gap-1">
            {prompt.questions.map((q, idx) => {
              const done = isQuestionAnswered(q, promptDrafts?.[q.questionId]);
              return (
                <button
                  key={q.questionId}
                  type="button"
                  data-active={idx === step}
                  aria-current={idx === step ? 'step' : undefined}
                  onClick={() => questionsApi.setStep(prompt.id, idx)}
                  className="shell-chip nerve-question-step min-h-[2.933rem]!"
                >
                  <Pane state={done ? 'operator' : 'off'} size="sm" />
                  <span className="truncate">{q.header || `Question ${idx + 1}`}</span>
                </button>
              );
            })}
          </nav>
        )}

        {context}
        <h3
          ref={headingRef}
          id={headingId}
          data-nav-head=""
          tabIndex={-1}
          className="m-0 text-[1rem] font-semibold leading-snug text-foreground outline-none [text-wrap:balance]"
        >
          {question.question}
        </h3>
        {multi && <p className="m-0 -mt-1 text-[0.867rem] text-muted-foreground">Choose any that apply.</p>}
        {showSummary && (
          <div id={detailId}>
            <WhatHappened summary={summary} awaiting={summaryAwaited} />
          </div>
        )}

        {optionsBlock}
        {answerBlock}
        {noticeBlock}

        <div className="flex flex-col gap-1 pt-0.5">
          <button
            type="button"
            disabled={primaryDisabled}
            onClick={goNext}
            className={cn(warmPrimary ? PRIMARY_BUTTON : OUTLINE_BUTTON, 'min-h-[2.933rem] w-full text-[1rem]')}
          >
            {primaryLabel}
          </button>
          <div className="-mb-1 flex flex-wrap items-center gap-x-5">
            {step > 0 && (
              <button
                type="button"
                disabled={waits}
                onClick={() => questionsApi.setStep(prompt.id, step - 1)}
                className={variantClass('text', true)}
              >
                Back
              </button>
            )}
            <button
              type="button"
              disabled={waits}
              onClick={skip}
              className={variantClass('text', true)}
            >
              Skip
            </button>
            {later && <LaterMenu control={later} compact={compact} hint={hints} />}
            {folded && hasSummary && step === 0 && openChatButton}
            {stillToAnswer && (
              <span className="ml-auto text-[0.867rem] text-muted-foreground">{stillToAnswer}</span>
            )}
          </div>
        </div>
      </article>
    );
  }

  return (
    <article
      data-testid="attention-question-card"
      data-nav-key={navKey}
      data-jump={jumpId}
      data-nav-current={hints || undefined}
      data-agent={prompt.agentId}
      aria-labelledby={headingId}
      aria-busy={submitting || undefined}
      onKeyDown={handleKeyDown}
      className={cn(
        'plate flex min-w-0 flex-col gap-2.5 px-4 py-3.5 outline-none',
        warmPrimary && 'plate-operator',
        hints && 'outline-1 outline-offset-1 outline-border',
      )}
    >
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[0.8rem]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Pane state="operator" label="Waiting on you" />
          <span
            className={cn(
              'font-display text-[0.867rem] font-semibold',
              hue ? 'name-hued' : 'text-foreground',
            )}
            style={nameHueStyle(hue)}
          >
            {agentName}
          </span>
          <span className="text-muted-foreground">asks you</span>
          {prompt.questions.length > 1 && (
            <span className="font-mono tabular text-muted-foreground">
              {`${step + 1} of ${prompt.questions.length}`}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {prompt.expiresAtMs !== undefined ? (
            <ExpiryCountdown expiresAtMs={prompt.expiresAtMs} className="font-mono tabular text-muted-foreground" />
          ) : (
            <span className="font-mono tabular text-muted-foreground">{ageWords}</span>
          )}
          {later && <LaterMenu control={later} compact={compact} hint={hints} />}
          {chatKey && (
            <button
              type="button"
              onClick={() => onOpen({ type: 'session', key: chatKey! })}
              className={cn(TEXT_BUTTON, 'text-[0.8rem]')}
            >
              Open chat
              <KeyHint show={hints} k="o" />
            </button>
          )}
        </div>
      </div>

      {/* Multi-question step chips */}
      {prompt.questions.length > 1 && (
        <nav aria-label="Questions" className="flex flex-wrap items-center gap-1">
          {prompt.questions.map((q, idx) => {
            const done = isQuestionAnswered(q, promptDrafts?.[q.questionId]);
            return (
              <button
                key={q.questionId}
                type="button"
                data-active={idx === step}
                aria-current={idx === step ? 'step' : undefined}
                onClick={() => questionsApi.setStep(prompt.id, idx)}
                className="shell-chip nerve-question-step"
              >
                <Pane state={done ? 'operator' : 'off'} size="sm" />
                <span className="truncate">{q.header || `Question ${idx + 1}`}</span>
              </button>
            );
          })}
        </nav>
      )}

      {/* Question prompt + optional thread gist */}
      <div className="flex flex-col gap-1">
        {context}
        <h3
          id={headingId}
          data-nav-head=""
          tabIndex={-1}
          className="m-0 text-[1rem] font-semibold leading-snug text-foreground outline-none"
        >
          {question.question}
        </h3>
        {multi && <p className="m-0 text-[0.8rem] text-muted-foreground">Choose any that apply.</p>}
        {step === 0 && <WhatHappened summary={summary} awaiting={summaryAwaited} />}
      </div>

      {optionsBlock}
      {answerBlock}
      {noticeBlock}

      {/* Footer actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-3">
          {step > 0 && (
            <button
              type="button"
              disabled={waits}
              onClick={() => questionsApi.setStep(prompt.id, step - 1)}
              className={cn(TEXT_BUTTON, 'text-[0.8rem]')}
            >
              Back
            </button>
          )}
          <button
            type="button"
            disabled={waits}
            onClick={skip}
            className={cn(TEXT_BUTTON, 'text-[0.8rem]')}
          >
            Skip
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          {stillToAnswer && (
            <span className="text-[0.8rem] text-muted-foreground">{stillToAnswer}</span>
          )}
          {/* The key hint sits with the button it presses, not after Skip. */}
          {!compact && (
            <span className="text-[0.8rem] text-muted-foreground [@media(pointer:coarse)]:hidden">
              <kbd className="cockpit-kbd">{isMac ? '⌘' : 'Ctrl'} Enter</kbd>{' '}
              {isLast ? 'submit' : 'next'}
            </span>
          )}
          <button
            type="button"
            disabled={primaryDisabled}
            onClick={goNext}
            className={cn(
              warmPrimary ? PRIMARY_BUTTON : OUTLINE_BUTTON,
              compact ? 'min-h-[2.933rem] px-4' : 'min-h-8 px-3.5',
            )}
          >
            {primaryLabel}
            <KeyHint show={hints} k="a" />
          </button>
        </div>
      </div>
    </article>
  );
});
