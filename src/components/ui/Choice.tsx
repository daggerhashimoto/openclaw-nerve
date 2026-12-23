import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface ChoiceOption<Value extends string> {
  value: Value;
  label: ReactNode;
  disabled?: boolean;
}

interface ChoiceProps<Value extends string> {
  /** What is chosen, as the group's name. */
  label: string;
  value: Value;
  options: readonly ChoiceOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * One of a few, in one frame. A radio group: one Tab press reaches it, the arrows move and pick,
 * and Home and End go to the first and the last.
 */
export function Choice<Value extends string>({ label, value, options, onChange, disabled = false, className }: ChoiceProps<Value>) {
  const ref = useRef<HTMLDivElement>(null);
  const open = options.filter((option) => !option.disabled && !disabled);
  const reachable = open.some((option) => option.value === value) ? value : open[0]?.value;

  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (open.length === 0) return;
    const focused = (document.activeElement as HTMLElement | null)?.dataset.value;
    const at = Math.max(0, open.findIndex((option) => option.value === (focused ?? value)));
    const next = (at + 1) % open.length;
    const last = (at - 1 + open.length) % open.length;
    const to = { ArrowRight: next, ArrowDown: next, ArrowLeft: last, ArrowUp: last, Home: 0, End: open.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const target = open[to].value;
    onChange(target);
    ref.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(target)}"]`)?.focus();
  }

  return (
    <div ref={ref} role="radiogroup" aria-label={label} className={cn('choice', className)} onKeyDown={move}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          data-value={option.value}
          aria-checked={option.value === value}
          tabIndex={option.value === reachable ? 0 : -1}
          disabled={disabled || option.disabled}
          className="choice-part focus-inside"
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
