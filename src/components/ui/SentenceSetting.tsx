import { useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuTrigger } from './Menu';

export interface SentenceOption {
  value: string;
  label: string;
  side?: ReactNode;
}

interface SentenceSettingProps {
  /** What the word sets, for screen readers: "Agent", "Time". */
  label: string;
  value: string;
  /** What the menu offers. Leave it out for a word that is only typed over. */
  options?: readonly SentenceOption[];
  /** Called with an option's value, or with what was typed. */
  onChange: (value: string) => void;
  /** The word can be typed over: a time, a number. */
  typed?: boolean;
  /** Up and Down while typing: a time moves by 15 minutes, a number by 1. Without it they open the menu. */
  onStep?: (direction: 1 | -1) => void;
  /** What stands there while nothing is typed. */
  placeholder?: string;
  /** The menu opens: what stood there then is what the choice is made against. */
  onOpen?: () => void;
  /** Typing is over: Enter, or the focus went elsewhere. For a word that is saved when it is done. */
  onDone?: () => void;
  /** Escape while typing. The key is used up, so nothing around the word closes. */
  onCancel?: () => void;
  /** What the word reads as, when that is not the label of the picked option. */
  display?: string;
  invalid?: boolean;
  disabled?: boolean;
  describedBy?: string;
  className?: string;
}

/**
 * A setting inside a sentence: a word with a blue line under it. It takes the size and face of the
 * sentence. A press opens its menu; with `typed` the word is a field, and a small arrow holds the
 * menu when there is one.
 */
export function SentenceSetting({
  label,
  value,
  options = [],
  onChange,
  typed = false,
  onStep,
  onOpen,
  placeholder,
  onDone,
  onCancel,
  display,
  invalid = false,
  disabled = false,
  describedBy,
  className,
}: SentenceSettingProps) {
  const [open, setOpen] = useState(false);
  const text = display ?? options.find((option) => option.value === value)?.label ?? value;
  const menu = (
    <MenuContent align={typed ? 'end' : 'start'}>
      <MenuChoices label={label} value={value} onValueChange={onChange}>
        {options.map((option) => (
          <MenuChoice key={option.value} value={option.value} side={option.side}>{option.label}</MenuChoice>
        ))}
      </MenuChoices>
    </MenuContent>
  );

  if (!typed) {
    return (
      <Menu open={open} onOpenChange={(next) => { if (next) onOpen?.(); setOpen(next); }}>
        <MenuTrigger disabled={disabled}>
          <button
            type="button"
            className={cn('setting reach', className)}
            aria-label={`${label}: ${text}`}
            aria-describedby={describedBy}
            data-invalid={invalid ? '' : undefined}
          >
            {text}
            <ChevronDown aria-hidden="true" />
          </button>
        </MenuTrigger>
        {menu}
      </Menu>
    );
  }

  function step(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && onDone) {
      event.preventDefault();
      // The blur that follows says that typing is over
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Escape' && onCancel) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (onStep && !event.altKey) {
      event.preventDefault();
      onStep(event.key === 'ArrowUp' ? 1 : -1);
    } else if (options.length > 0) {
      event.preventDefault();
      setOpen(true);
    }
  }

  return (
    <span className={cn('setting cursor-text', className)} data-invalid={invalid ? '' : undefined} data-disabled={disabled ? '' : undefined}>
      <input
        type="text"
        className="setting-text"
        style={{ '--setting-length': Math.max(1, (value || placeholder || '').length) } as CSSProperties}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onBlur={onDone}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={step}
      />
      {options.length > 0 && (
        <Menu open={open} onOpenChange={setOpen}>
          <MenuTrigger disabled={disabled}>
            <button type="button" className="setting-open reach" aria-label={`Pick: ${label}`} tabIndex={-1}>
              <ChevronDown aria-hidden="true" />
            </button>
          </MenuTrigger>
          {menu}
        </Menu>
      )}
    </span>
  );
}
