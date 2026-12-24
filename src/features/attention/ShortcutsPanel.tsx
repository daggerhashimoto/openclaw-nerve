/** The keys of the Desk and of a chat's message box, in one window. `?` opens and closes it. */

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Keycap } from '@/components/ui/Keycap';

/** `then` marks a sequence (g then n); other key pairs are alternatives. */
const SHORTCUTS: Array<{ keys: string[]; label: string; then?: boolean }> = [
  { keys: ['j', 'k'], label: 'Next or previous item' },
  { keys: ['Enter'], label: 'Open or close it' },
  { keys: ['a'], label: 'Approve, allow, retry or run. A group opens first, a again takes all. On a question: Next, or Submit answer' },
  { keys: ['x'], label: 'Reject or deny. On a question: Skip' },
  { keys: ['c'], label: 'Send back with a note' },
  { keys: ['r'], label: 'Reply' },
  { keys: ['s'], label: 'Stop a run, s again to confirm' },
  { keys: ['p'], label: 'Pause a cron' },
  { keys: ['e'], label: 'Mark seen. On a question from a chat, a review or a proposal: Dismiss' },
  { keys: ['h'], label: 'Later' },
  { keys: ['v'], label: 'Show the chat beside it, or hide it' },
  { keys: ['o'], label: 'Open the task, the cron or the chat it comes from' },
  { keys: ['1', '9'], label: 'Pick an answer' },
  { keys: ['u'], label: 'Undo the last action' },
  { keys: ['n'], label: 'Show what is new' },
  { keys: ['g', 'n'], label: 'Go to the top', then: true },
  { keys: ['g', 's'], label: 'Go to Working', then: true },
  { keys: ['g', 't'], label: 'Go to Done today', then: true },
  { keys: ['/'], label: 'Go to the box' },
  { keys: ['?'], label: 'Open or close this window' },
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
    <dl className="desk-keys">
      {rows.map(({ keys, label, then }) => (
        <div key={label} className="contents">
          <dt>
            {keys.map((key, index) => (
              <span key={key} className="inline-flex items-center gap-[0.2667rem]">
                {index > 0 && then && <span className="type-small">then</span>}
                <Keycap>{key}</Keycap>
              </span>
            ))}
          </dt>
          <dd className="type-small">{label}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ShortcutsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        data-testid="attention-shortcuts"
        className="desk-keys-window"
        onKeyDown={(event) => {
          if (event.key !== '?') return;
          event.preventDefault();
          onClose();
        }}
      >
        <DialogHeader>
          <DialogTitle>Keys</DialogTitle>
          <DialogDescription>They rest while you type.</DialogDescription>
        </DialogHeader>
        <h3 className="type-card">On the Desk</h3>
        <Keys rows={SHORTCUTS} />
        <h3 className="type-card">In a chat</h3>
        <Keys rows={CHAT_SHORTCUTS} />
      </DialogContent>
    </Dialog>
  );
}
