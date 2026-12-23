/**
 * The board's keys in one small popover, opened with ? (or the keycap on the heading row).
 */

import { cn } from '@/lib/utils';
import { variantClass } from './actionStyles';

/** `then` marks a sequence (g then n); other key pairs are alternatives. */
const SHORTCUTS: Array<{ keys: string[]; label: string; then?: boolean }> = [
  { keys: ['j', 'k'], label: 'Next or previous item' },
  { keys: ['Enter'], label: 'Open or close the item' },
  { keys: ['a'], label: 'Approve, allow, retry or run (a group opens first, a again for all); on a question, Next or Submit' },
  { keys: ['x'], label: 'Reject or deny; on a question, Skip (with Undo)' },
  { keys: ['c'], label: 'Request changes' },
  { keys: ['r'], label: 'Reply' },
  { keys: ['s'], label: 'Stop (s again to confirm)' },
  { keys: ['p'], label: 'Pause a cron' },
  { keys: ['e'], label: 'Mark seen; on a chat question, review or proposal, Dismiss (with Undo)' },
  { keys: ['h'], label: 'Later' },
  { keys: ['o'], label: 'Open the source' },
  { keys: ['u'], label: 'Undo the last action' },
  { keys: ['n'], label: 'Show new items' },
  { keys: ['g', 'n'], label: 'Go to Needs you', then: true },
  { keys: ['g', 's'], label: 'Go to Working', then: true },
  { keys: ['g', 't'], label: 'Go to Completed today', then: true },
  { keys: ['/'], label: 'Ask the agent' },
  { keys: ['?'], label: 'Show or hide these keys' },
];

/** The keys of a chat's message box. Its bar has only the most used one of them. */
const CHAT_SHORTCUTS: typeof SHORTCUTS = [
  { keys: ['↵'], label: 'Send, or submit the answer' },
  { keys: ['⇧ ↵'], label: 'A new line' },
  { keys: ['⇧ ⇧'], label: 'Dictate: Left Shift twice; once more sends it' },
  { keys: ['1', '9'], label: 'Pick an answer' },
  { keys: ['Esc'], label: 'Fold the question, or stop the reply' },
  { keys: ['↑', '↓'], label: 'Earlier messages' },
  { keys: ['⌘ K'], label: 'Commands' },
];

function Keys({ rows }: { rows: typeof SHORTCUTS }) {
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 text-[0.8rem] sm:grid-cols-[auto_1fr_auto_1fr]">
      {rows.map(({ keys, label, then }) => (
        <div key={label} className="contents">
          <dt className="flex items-center gap-1">
            {keys.map((key, index) => (
              <span key={key} className="inline-flex items-center gap-1">
                {index > 0 && then && <span className="text-muted-foreground">then</span>}
                <kbd className="cockpit-kbd">{key}</kbd>
              </span>
            ))}
          </dt>
          <dd className="m-0 text-muted-foreground">{label}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ShortcutsPanel({ compact, onClose }: { compact: boolean; onClose: () => void }) {
  return (
    <section
      aria-labelledby="attention-shortcuts"
      data-testid="attention-shortcuts"
      // A popover over the board: the popover ground and the menu token (a soft shadow in Night
      // light, the hard print in Workbench).
      className={cn('nerve-menu-shadow flex min-w-0 flex-col gap-2 rounded-[3px] border border-border bg-popover px-3 py-2.5', compact ? 'mx-4' : 'max-w-[34rem]')}
    >
      <div className="flex items-center gap-2">
        <h2 id="attention-shortcuts" className="m-0 text-[0.867rem] font-semibold text-foreground">Keyboard</h2>
        <span className="text-[0.8rem] text-muted-foreground">Off while you type</span>
        <span className="flex-1" />
        <button type="button" onClick={onClose} className={cn(variantClass('text', compact), 'text-[0.8rem]')}>
          Close
        </button>
      </div>
      <Keys rows={SHORTCUTS} />
      <h3 className="m-0 text-[0.867rem] text-foreground">In a chat</h3>
      <Keys rows={CHAT_SHORTCUTS} />
    </section>
  );
}
