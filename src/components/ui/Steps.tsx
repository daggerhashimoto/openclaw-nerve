import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Diamond, type DiamondState } from './Diamond';

export type StepState = Extract<DiamondState, 'done' | 'now' | 'needs' | 'failed' | 'next' | 'stopped' | 'steered' | 'nothing'>;

/** What a step's color says, for people who cannot see it. A finished step needs no word. */
const SPOKEN: Record<StepState, string> = {
  done: '',
  now: 'Now: ',
  needs: 'Needs you: ',
  failed: 'Failed: ',
  next: 'Still to come: ',
  stopped: 'Stopped: ',
  steered: '',
  nothing: '',
};

/** The words of a step take their color from its state. */
const INK: Record<StepState, string> = {
  done: 'text-foreground',
  now: 'text-heading',
  needs: 'text-heading',
  failed: 'text-red-text',
  next: 'text-muted-foreground',
  stopped: 'text-muted-foreground',
  steered: 'text-heading',
  nothing: 'text-foreground',
};

interface StepsProps {
  children: ReactNode;
  /** From one diamond to the next: 29, or up to 32 where a plan is all there is. */
  gap?: number;
  /** From a diamond to its words: 19, or 17 with a gap of 32. */
  indent?: number;
  label?: string;
  className?: string;
}

/** Steps standing on a thin line, a diamond each. The children are Step elements. */
export function Steps({ children, gap, indent, label, className }: StepsProps) {
  return (
    <ol
      className={cn('steps', className)}
      aria-label={label}
      style={{ '--step-gap': gap, '--step-indent': indent } as CSSProperties}
    >
      {children}
    </ol>
  );
}

interface StepProps {
  state: StepState;
  /** What was done. */
  children: ReactNode;
  /** On what, muted, on the same line: a path, a host, "needs your OK". */
  on?: ReactNode;
  /** Set `on` in mono: a file, a command. */
  mono?: boolean;
  /** How long it took, or its running clock. */
  time?: ReactNode;
  /** Whatever hangs under the step: a second line, a diff. */
  below?: ReactNode;
  className?: string;
}

export function Step({ state, children, on, mono = false, time, below, className }: StepProps) {
  return (
    <li className={cn('step', className)} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
      <span className="step-mark">
        <Diamond state={state} />
      </span>
      <div className="step-words">
        <span className={cn('type-text leading-none', INK[state])}>
          {SPOKEN[state] && <span className="sr-only">{SPOKEN[state]}</span>}
          {children}
        </span>
        {on && (
          <>
            {' '}
            <span className={cn('leading-none', mono ? 'type-mono text-[0.8333rem]' : 'type-small')}>{on}</span>
          </>
        )}
        {below}
      </div>
      {time != null && <span className={cn('step-time type-mono', state === 'now' && 'text-live-text')}>{time}</span>}
    </li>
  );
}

interface StepLineProps {
  steps: readonly StepState[];
  /** What the line says as a whole: "Step 3 of 5, Test the limiter". */
  label?: string;
  /** Keep the current diamond still, as on a board with many cards. */
  still?: boolean;
  /** Between two diamonds: 12, or 10 on a card. */
  gap?: number;
  className?: string;
}

/** The same steps lying on their line, 12 apart. Up to 8 are drawn; a longer run says its count in words beside it. */
export function StepLine({ steps, label, still, gap, className }: StepLineProps) {
  return (
    <span
      className={cn('step-line', className)}
      style={gap === undefined ? undefined : ({ '--step-gap': gap } as CSSProperties)}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      {steps.map((state, index) => <Diamond key={index} state={state} still={still} />)}
    </span>
  );
}
