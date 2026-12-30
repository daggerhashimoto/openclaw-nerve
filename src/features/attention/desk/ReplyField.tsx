import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEventHandler, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { MentionMenu } from '@/features/chat/box/MentionMenu';
import { PillText } from '@/features/chat/box/PillText';
import { useAgents } from '@/features/sessions/useAgents';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useMentionMenu } from '@/hooks/useMentionMenu';
import { isComposing } from '@/lib/isComposing';
import { canSend, startSend, type ReplyConfig } from '../replies';
import { useEscapeWithin } from '../triage';
import { useReplyBusy } from '../useInlineReplies';
import { useDeskEnv } from './deskEnv';
import { useSendField } from './useSendField';

export interface ReplyFieldProps {
  config: ReplyConfig;
  sessionKey: string;
  name?: string;
  /** Closes the field. Without it the field is always there, and Escape only leaves it. */
  onClose?: () => void;
  /** Goes ahead of the words, so that the agent knows what they are about. */
  context?: string;
  /** Before the name: "Reply to", "Nudge", "Ask". */
  verb?: string;
  onSent?: () => void;
  held?: { draft: string; setDraft: (text: string) => void };
  /** Send is the one blue button. */
  main?: boolean;
  /** Takes the focus as it opens. */
  focus?: boolean;
}

/** A field for one chat: Enter sends, and it closes once the gateway has the message. */
export function ReplyField({ config, sessionKey, name, onClose, context, verb = 'Reply to', onSent, held, main = false, focus = true }: ReplyFieldProps) {
  const { compact } = useDeskEnv();
  const busy = useReplyBusy(config.store, sessionKey);
  const form = useRef<HTMLFormElement>(null);
  const { draft, setDraft, input, submit, onKeyDown } = useSendField((text) => {
    const sending = startSend(config, sessionKey, busy, context && text.trim() ? `${context}\n\n${text.trim()}` : text, 'item');
    if (sending) onSent?.();
    return sending;
  }, held, onClose);
  const cancel = () => {
    setDraft('');
    onClose?.();
  };
  useEffect(() => {
    if (!focus) return;
    if (!compact) {
      input.current?.focus();
      return;
    }
    // After the press has ended, or the phone's keyboard does not come up
    const timer = setTimeout(() => input.current?.focus({ preventScroll: true }), 30);
    return () => clearTimeout(timer);
  }, [input, compact, focus]);
  const words = name ? `${verb} ${name}` : `${verb} the agent`;
  return (
    <form ref={form} data-owns-escape={onClose ? '' : undefined} className="desk-field-form" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <DeskTextField
        ref={input} draft={draft} setDraft={setDraft} onKeyDown={onKeyDown}
        label={words} placeholder={words} agentId={getSessionAgentId(sessionKey)}
        form={form} onCancel={onClose && cancel}
      />
      <span className="desk-buttons">
        <Button type="submit" size={main ? undefined : 'row'} variant={main ? 'main' : 'outline'} disabled={!canSend(config, sessionKey, busy, draft)}>Send</Button>
        {onClose && <Button size="row" variant="quiet" onClick={cancel}>Cancel</Button>}
        {!config.connected && <span className="type-small">{config.connecting ? 'Connecting' : 'Not connected'}</span>}
      </span>
    </form>
  );
}

interface DeskTextFieldProps {
  ref: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  setDraft: (text: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>;
  label: string;
  placeholder: string;
  agentId?: string | null;
  enabled?: boolean;
  /** Only an inline reply owns the surrounding form's Escape key. */
  form?: RefObject<HTMLFormElement | null>;
  onCancel?: () => void;
}

/** Both Desk composers keep the textarea in control of editing and selection. */
export function DeskTextField({
  ref: input, draft, setDraft, onKeyDown, label, placeholder, agentId, enabled = true, form, onCancel,
}: DeskTextFieldProps) {
  const agents = useAgents();
  const agentIds = useMemo(() => new Set(agents.map(({ id }) => id.toLowerCase())), [agents]);
  const pendingCaret = useRef<number | null>(null);
  const mention = useMentionMenu({
    agents, agentId, enabled,
    read: () => ({
      text: draft, caret: input.current?.selectionStart ?? draft.length, caretEnd: input.current?.selectionEnd,
    }),
    apply: ({ text, caret }) => {
      pendingCaret.current = caret;
      setDraft(text);
      input.current?.focus();
    },
  });
  const { reset: resetMention } = mention;
  // Completing a word may only advance the caret, without changing the controlled value.
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null) return;
    pendingCaret.current = null;
    input.current?.setSelectionRange(at, at);
  });
  const open = enabled && mention.open;
  // A send or cancel clears the field, so the menu and any put-away query go with it
  useEffect(() => {
    if (!draft) resetMention();
  }, [draft, resetMention]);
  useBackHandler(open, mention.dismiss);
  useEscapeWithin(form ?? input, () => onCancel?.(), Boolean(onCancel) && !open);
  const sync = (field: HTMLTextAreaElement) => {
    if (!enabled) return;
    if (field.selectionStart !== field.selectionEnd) resetMention();
    else mention.sync(field.value, field.selectionStart);
  };
  const className = form ? 'desk-field' : 'desk-ask-text';
  return (
    <span className={form ? 'desk-field-wrap' : 'desk-ask-wrap'}>
      <textarea
        ref={input}
        rows={1}
        value={draft}
        placeholder={placeholder}
        aria-label={label}
        aria-autocomplete={enabled ? 'list' : undefined}
        aria-controls={open ? mention.id : undefined}
        aria-activedescendant={open && mention.options.length && mention.selected >= 0 ? `${mention.id}-${mention.selected}` : undefined}
        maxLength={20000}
        onChange={({ currentTarget }) => { setDraft(currentTarget.value); sync(currentTarget); }}
        onSelect={({ currentTarget }) => sync(currentTarget)}
        onBlur={resetMention}
        onKeyDown={(event) => {
          if (!isComposing(event) && open && mention.handleKeyDown(event)) return;
          onKeyDown(event);
        }}
        className={className}
        data-reply-field={form ? '' : undefined}
        data-ask-input={form ? undefined : ''}
      />
      {enabled && <PillText text={draft} agentIds={agentIds} source={input} className={className} />}
      {open && (
        <MentionMenu
          id={mention.id} kind={mention.kind} status={mention.status}
          options={mention.options} selected={mention.selected} onPick={mention.pick}
        />
      )}
    </span>
  );
}
