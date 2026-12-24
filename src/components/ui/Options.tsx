import { createContext, useContext, useRef, type ComponentProps, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface OptionListContext {
  multiple: boolean;
}
const ListContext = createContext<OptionListContext>({ multiple: false });

interface OptionListProps extends ComponentProps<'div'> {
  /** The question, as the group's name. Or pass aria-labelledby. */
  label?: string;
  /** Several answers are allowed: the keys switch on and off. */
  multiple?: boolean;
  /** 50 high on the Desk and a task's page, 44 in the message box. */
  size?: 50 | 44;
  /** How wide the labels may be before the descriptions start: 220, or 210 in the message box. */
  labelWidth?: number;
  /** Prints the hard shadow, as the large question on the Desk does. */
  print?: boolean;
  /** The descriptions stand under their labels at every width, as on a task's page. */
  stacked?: boolean;
}

/**
 * Options in one frame. Up and Down (Home, End) move through the rows, Space and Enter pick. The
 * keys 1 to 9 belong to whoever owns the question: listen for them there with numberKeyOf().
 */
export function OptionList({ label, multiple = false, size = 50, print = false, stacked = false, labelWidth, className, style, onKeyDown, children, ...props }: OptionListProps) {
  const ref = useRef<HTMLDivElement>(null);

  function move(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const rows = Array.from(ref.current?.querySelectorAll<HTMLElement>('button.option:not(:disabled)') ?? []);
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const to = {
      ArrowDown: (at + 1) % rows.length,
      ArrowUp: (at - 1 + rows.length) % rows.length,
      Home: 0,
      End: rows.length - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    rows[to].focus();
  }

  return (
    <ListContext.Provider value={{ multiple }}>
      <div
        ref={ref}
        role={multiple ? 'group' : 'radiogroup'}
        aria-label={label}
        className={cn('option-list', className)}
        data-size={size}
        data-print={print ? '' : undefined}
        data-stacked={stacked ? '' : undefined}
        style={labelWidth === undefined ? style : ({ ...style, '--option-label': labelWidth } as CSSProperties)}
        onKeyDown={move}
        {...props}
      >
        {children}
      </div>
    </ListContext.Provider>
  );
}

interface OptionProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** The key that picks it, 1 to 9. */
  number?: number;
  label: ReactNode;
  description?: ReactNode;
  picked: boolean;
  /** The agent prefers it: says "Recommended." in blue before the description. */
  recommended?: boolean;
}

/** One option: number key, label, description. The whole row is the button. */
export function Option({ number, label, description, picked, recommended = false, className, type, ...props }: OptionProps) {
  const { multiple } = useContext(ListContext);
  return (
    <button
      type={type ?? 'button'}
      role={multiple ? 'checkbox' : 'radio'}
      aria-checked={picked}
      aria-keyshortcuts={number ? String(number) : undefined}
      data-stands={typeof label === 'string' ? `option ${label}` : undefined}
      className={cn('option focus-inside', className)}
      {...props}
    >
      <NumberKey>{number ?? ''}</NumberKey>
      <span className="type-text text-heading">{label}</span>
      {' '}
      <span className="type-small">
        {recommended && <span className="text-info">Recommended.</span>}
        {recommended && description ? ' ' : null}
        {description}
      </span>
    </button>
  );
}

/** A number in a key of 22. Inside a picked option or a pressed button it turns solid blue by itself. */
export function NumberKey({ children, picked, className }: { children: ReactNode; picked?: boolean; className?: string }) {
  return (
    <span className={cn('number-key', className)} data-picked={picked ? '' : undefined} aria-hidden="true">
      {children}
    </span>
  );
}
