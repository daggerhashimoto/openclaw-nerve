/**
 * Later on the board: the muted Later action with its small menu of four choices, and the
 * folded "Later (2)" group at the end of Waiting on you, where each parked item says when it
 * comes back ("until 18:00", in mono) and can be brought back now. Dismiss, where the item has
 * it, is a text button right after Later.
 *
 * The menu opens from the text button or the h key, takes focus on its first choice, moves with
 * the arrow keys, and closes on Escape or a click elsewhere, giving focus back to the button.
 */

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { cn } from '@/lib/utils';
import { useBackHandler } from '@/hooks/useBackHandler';
import { formatDayClock } from './briefCopy';
import { variantClass } from './actionStyles';
import { KeyHint } from './KeyHint';
import { isDismissal, LATER_CHOICES, laterUntil, laterWords, type LaterChoice } from './later';
import type { ParkedItem } from './buildBoard';
import { useEscapeWithin, useLaterMenuOpen } from './triage';

export interface LaterControl {
  itemKey?: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  choose: (choice: LaterChoice) => void;
  now: number;
  /** Dismisses the item (a question, a review, a proposal), or marks a promoted failure seen. */
  dismiss?: () => void;
  /** Optional label override for the e-key action button (e.g. "Mark seen" on a promoted failure). */
  dismissLabel?: string;
  /** Optional accessible label override for the e-key action button. */
  dismissAriaLabel?: string;
}

/** The time a choice means, beside it in the menu: "19:42", "Mon 09:00". */
function choiceTime(choice: LaterChoice, now: number): string {
  const until = laterUntil(choice, now);
  return until === undefined ? '' : formatDayClock(until, now);
}

export function LaterMenu({
  control,
  compact,
  hint = false,
  align = 'right',
  className,
}: {
  control: LaterControl;
  compact: boolean;
  /** Shows the h keycap. */
  hint?: boolean;
  /** Horizontal alignment of the desktop dropdown relative to its trigger. */
  align?: 'left' | 'right';
  className?: string;
}) {
  const { itemKey, open: propOpen, setOpen, choose, now, dismiss, dismissLabel, dismissAriaLabel } = control;
  const open = useLaterMenuOpen(itemKey, propOpen);
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = (restore = true) => {
    setOpen(false);
    if (restore) buttonRef.current?.focus();
  };
  useEscapeWithin(rootRef, () => close(), open);
  // Android hardware back closes the Later menu before it leaves the brief, and like
  // Escape it puts focus back on the Later button.
  useBackHandler(open, () => close());

  // On phones, measure the docked AskBox so the sheet always sits cleanly above it.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !compact || !menu) return;
    const findDock = () =>
      document.querySelector<HTMLElement>('[data-testid="attention-ask-dock"]') ??
      document.querySelector<HTMLElement>('section[aria-label="Ask the agent"]');
    const updateBottom = () => {
      const dock = findDock();
      if (!dock) {
        menu.style.removeProperty('bottom');
        return;
      }
      const rect = dock.getBoundingClientRect();
      if (rect.height > 0 && window.innerHeight > 0 && rect.top > window.innerHeight * 0.4 && rect.top < window.innerHeight) {
        const clearance = Math.ceil(window.innerHeight - rect.top) + 8;
        // The floor is a docked AskBox of one line: the Desk has no status bar under it on a phone.
        menu.style.bottom = `${Math.max(clearance, 85)}px`;
      } else {
        menu.style.removeProperty('bottom');
      }
    };
    updateBottom();
    window.addEventListener('resize', updateBottom);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      const dock = findDock();
      if (dock) {
        observer = new ResizeObserver(updateBottom);
        observer.observe(dock);
      }
    }
    return () => {
      window.removeEventListener('resize', updateBottom);
      observer?.disconnect();
    };
  }, [open, compact]);

  // Focus the first choice: immediately on desktop for keyboard triage, after paint on phones.
  useEffect(() => {
    if (!open) return;
    if (!compact) {
      rootRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        rootRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [open, compact]);

  // A click anywhere else closes it.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, setOpen]);

  const move = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    event.stopPropagation();
    const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <>
      <span ref={rootRef} data-owns-escape="" className={cn('relative inline-flex shrink-0', className)}>
        <button
          ref={buttonRef}
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation();
            setOpen(!open);
          }}
          className={cn(
            variantClass('text', compact),
            'shrink-0',
            compact && 'inline-flex items-center',
          )}
        >
          Later
          <KeyHint show={hint && !compact} k="h" />
        </button>
        {open && (
          <div
            ref={menuRef}
            role="menu"
            aria-label="Later"
            data-testid="later-menu"
            onKeyDown={move}
            className={cn(
              'nerve-menu-shadow flex flex-col rounded-[3px] border border-border bg-popover py-1 animate-slide-down',
              // On a phone the button can sit anywhere along a row, so the menu spans the screen
              // above the docked AskBox instead of hanging off the button.
              compact
                ? 'fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom,0px)+7.5rem)] z-50'
                : cn('absolute top-full z-30 mt-1 min-w-[15rem]', align === 'left' ? 'left-0' : 'right-0'),
            )}
          >
            {LATER_CHOICES.map(({ choice, label }) => (
              <button
                key={choice}
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  close(false);
                  choose(choice);
                }}
                className={cn(
                  'flex cursor-pointer items-center gap-4 px-3 text-left text-[0.867rem] text-foreground transition-colors duration-[120ms] hover:bg-raised focus-visible:bg-raised focus-visible:outline-none',
                  compact ? 'min-h-[2.933rem]' : 'min-h-7',
                )}
              >
                <span className="flex-1">{label}</span>
                <span className="font-mono text-[0.8rem] tabular text-muted-foreground">{choiceTime(choice, now)}</span>
              </button>
            ))}
          </div>
        )}
      </span>
      {dismiss && (
        <button
          type="button"
          aria-label={dismissAriaLabel}
          onClick={(event) => {
            event.stopPropagation();
            dismiss();
          }}
          className={cn(variantClass('text', compact), 'shrink-0', compact && 'inline-flex items-center')}
        >
          {dismissLabel ?? 'Dismiss'}
          <KeyHint show={hint && !compact} k="e" />
        </button>
      )}
    </>
  );
}

/**
 * The parked items, folded to their count at the end of Waiting on you. Each line: a dark pane
 * (a parked item never lights), its title, when it comes back in mono ("dismissed" for a
 * dismissal, which does not), and Bring back. With only dismissals in it the group is titled
 * Dismissed.
 */
export const LaterGroup = memo(function LaterGroup({
  items,
  now,
  compact,
  onBringBack,
}: {
  items: ParkedItem[];
  now: number;
  compact: boolean;
  onBringBack: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const dismissedCount = items.filter(({ entry }) => isDismissal(entry)).length;
  const laterCount = items.length - dismissedCount;
  return (
    <div data-testid="attention-later" className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="attention-later-list"
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'flex cursor-pointer items-center gap-1 self-start text-[0.867rem] text-muted-foreground hover:text-foreground',
          compact ? 'min-h-[2.933rem] px-4' : 'min-h-7 pl-1',
        )}
      >
        {laterCount > 0 && (
          <>
            {'Later '}
            <span className="font-mono tabular">{`(${laterCount})`}</span>
          </>
        )}
        {laterCount > 0 && dismissedCount > 0 && ' · '}
        {dismissedCount > 0 && (
          <>
            {'Dismissed '}
            <span className="font-mono tabular">{`(${dismissedCount})`}</span>
          </>
        )}
        <ChevronRight size={14} aria-hidden="true" className={cn('shrink-0 transition-transform duration-[120ms]', open && 'rotate-90')} />
      </button>
      {open && (
        <ul id="attention-later-list" className={cn('m-0 flex list-none flex-col p-0', compact && 'px-4')}>
          {items.map(({ item, entry }) => (
            <li
              key={item.key}
              data-testid="later-line"
              data-jump={`${item.source}:${item.sourceId}`}
              className={cn('flex min-w-0 items-center gap-x-2.5 text-[0.867rem]', compact ? 'min-h-[2.933rem] border-b border-border' : 'min-h-7 pl-1')}
            >
              <Pane state="off" label={isDismissal(entry) ? 'Dismissed' : entry.wake === 'change' ? 'Later until it changes' : 'Later'} />
              <span className="min-w-0 flex-1 truncate text-foreground">
                {item.title}
                {/* A chat question is titled with its agent; the question follows, as on its live row. */}
                {item.kind === 'ask' && item.detail.ask && item.detail.ask !== item.title && (
                  <>
                    <span aria-hidden="true" className="text-muted-foreground">{' · '}</span>
                    {item.detail.ask}
                  </>
                )}
              </span>
              <span className="shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground">{laterWords(entry, now)}</span>
              <button
                type="button"
                onClick={() => onBringBack(item.key)}
                aria-label={`Bring back ${item.title}`}
                className={cn(variantClass('text', compact), 'shrink-0 text-[0.8rem]')}
              >
                Bring back
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
