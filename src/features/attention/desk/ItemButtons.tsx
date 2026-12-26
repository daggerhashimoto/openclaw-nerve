import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';
import { KeyHint } from '../KeyHint';
import { focusNavItem, useEscapeWithin, useHints } from '../triage';
import { KEY_FOR_ACTION, type ActionId, type ItemActionsState } from '../useAttentionActions';

interface ActionProps {
  state: ItemActionsState;
  action: ActionId;
  className?: string;
}

/** A press on an action. Send back opens its note, and closes it again. */
function press(state: ItemActionsState, action: ActionId) {
  if (action === 'request-changes' && state.noteOpen) state.setNoteOpen(false);
  else state.begin(action);
}

interface ActionButtonProps extends ActionProps {
  main?: boolean;
  /** Of a row: 32 high and as wide as its place. */
  row?: boolean;
  /** Says why it cannot be pressed yet, such as before the end of a command was in view. */
  locked?: string;
}

export function ActionButton({ state, action, main = false, row = false, locked, className }: ActionButtonProps) {
  const hints = useHints(state.itemKey);
  return (
    <Button
      variant={main ? 'main' : 'outline'}
      size={row ? 'row' : 'default'}
      busy={state.busy === action}
      aria-label={action === 'run-cron' && state.busy !== action && state.done !== action ? 'Run now' : undefined}
      disabled={state.isLocked(action)}
      aria-disabled={locked ? true : undefined}
      title={locked}
      aria-expanded={action === 'request-changes' ? state.noteOpen : undefined}
      className={className}
      onClick={(event) => {
        event.stopPropagation();
        press(state, action);
      }}
    >
      {state.labelOf(action)}
      <KeyHint show={hints} k={KEY_FOR_ACTION[action]} />
    </Button>
  );
}

export function ActionWord({ state, action, className }: ActionProps) {
  const hints = useHints(state.itemKey);
  return (
    <WordButton
      disabled={state.isLocked(action)}
      aria-expanded={action === 'request-changes' ? state.noteOpen : undefined}
      className={className}
      onClick={(event) => {
        event.stopPropagation();
        press(state, action);
      }}
    >
      {state.labelOf(action)}
      <KeyHint show={hints} k={KEY_FOR_ACTION[action]} />
    </WordButton>
  );
}

/** Asked once, in the place of Stop: the first press asks, the second one stops. */
export function StopConfirm({ state }: { state: ItemActionsState }) {
  const hints = useHints(state.itemKey);
  return (
    <span className="desk-buttons" role="group" aria-label="Stop this run?">
      <span>Stop this run?</span>
      {/* It takes the focus that Stop had */}
      <Button size="row" autoFocus disabled={state.locked} onClick={(event) => { event.stopPropagation(); void state.run('stop'); }}>
        Stop
        <KeyHint show={hints} k="s" />
      </Button>
      <WordButton
        disabled={state.locked}
        onClick={(event) => {
          event.stopPropagation();
          state.setConfirming(false);
          focusNavItem(document, state.itemKey);
        }}
      >
        Keep it running
      </WordButton>
    </span>
  );
}

/** The note that goes back with a task. Without words there is nothing to send. Cancel and Escape keep nothing. */
export function BackNote({ state }: { state: ItemActionsState }) {
  const form = useRef<HTMLFormElement>(null);
  const close = () => {
    state.setNote('');
    state.setNoteOpen(false);
  };
  useEscapeWithin(form, close);
  const ready = state.note.trim().length > 0;
  return (
    <form
      ref={form}
      data-owns-escape=""
      className="desk-field-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void state.run('request-changes');
      }}
    >
      <Input
        aria-label="What needs to change"
        placeholder="What needs to change"
        value={state.note}
        disabled={state.locked}
        maxLength={5000}
        autoFocus
        onChange={(event) => state.setNote(event.target.value)}
      />
      <span className="desk-buttons">
        <Button type="submit" size="row" disabled={state.locked || !ready}>Send back</Button>
        <Button size="row" variant="quiet" disabled={state.locked} onClick={close}>Cancel</Button>
      </span>
    </form>
  );
}

export function ActionError({ message, className }: { message: string; className?: string }) {
  return <p role="alert" className={cn('type-small text-red-text [overflow-wrap:anywhere]', className)}>{message}</p>;
}
