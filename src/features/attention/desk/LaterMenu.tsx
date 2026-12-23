import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu';
import { WordButton } from '@/components/ui/WordButton';
import { formatDayClock } from '@/lib/timeWords';
import { KeyHint } from '../KeyHint';
import { LATER_CHOICES, laterUntil, type LaterChoice } from '../later';
import { focusNavItem, useHints, useLaterMenuOpen } from '../triage';

export interface LaterControl {
  itemKey: string;
  setOpen: (open: boolean) => void;
  /** Without it there is no Later, only what `dismiss` does. */
  choose?: (choice: LaterChoice) => void;
  now: number;
  /** Takes a question, a review or a proposal off the Desk for good, or marks a failure as seen. */
  dismiss?: () => void;
  dismissLabel?: string;
  dismissAriaLabel?: string;
}

/** The time a choice means: "19:42", "Mon 09:00". */
function timeOf(choice: LaterChoice, now: number): string {
  const until = laterUntil(choice, now);
  return until === undefined ? '' : formatDayClock(until, now);
}

/**
 * Later with its four times. The key `h` opens it. The word it hangs on is only there while the row has the
 * pointer or the focus, so what is closed gives the focus to the row.
 */
export function LaterMenu({ control, align = 'end' }: { control: LaterControl; align?: 'start' | 'end' }) {
  const { itemKey, setOpen, choose, now } = control;
  const open = useLaterMenuOpen(itemKey, false);
  const hints = useHints(itemKey);
  if (!choose) return null;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger>
        <WordButton onClick={(event) => event.stopPropagation()}>
          Later
          <KeyHint show={hints} k="h" />
        </WordButton>
      </MenuTrigger>
      <MenuContent
        align={align}
        aria-label="Later"
        data-testid="later-menu"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // A choice has sent the focus on to the next row by now
          if (!document.activeElement || document.activeElement === document.body) focusNavItem(document, itemKey);
        }}
      >
        {LATER_CHOICES.map(({ choice, label }) => (
          <MenuItem key={choice} side={<span className="type-mono">{timeOf(choice, now)}</span>} onSelect={() => choose(choice)}>{label}</MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Dismiss, or Mark seen on a failure: the key `e`. */
export function DismissWord({ control: { itemKey, dismiss, dismissLabel = 'Dismiss', dismissAriaLabel } }: { control: LaterControl }) {
  const hints = useHints(itemKey);
  if (!dismiss) return null;
  return (
    <WordButton aria-label={dismissAriaLabel} onClick={(event) => { event.stopPropagation(); dismiss(); }}>
      {dismissLabel}
      <KeyHint show={hints} k="e" />
    </WordButton>
  );
}
