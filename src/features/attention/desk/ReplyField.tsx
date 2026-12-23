import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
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
  useEscapeWithin(form, cancel, Boolean(onClose));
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
      <textarea
        ref={input}
        rows={1}
        value={draft}
        placeholder={words}
        aria-label={words}
        maxLength={20000}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        className="desk-field"
        data-reply-field=""
      />
      <span className="desk-buttons">
        <Button type="submit" size={main ? undefined : 'row'} variant={main ? 'main' : 'outline'} disabled={!canSend(config, sessionKey, busy, draft)}>Send</Button>
        {onClose && <Button size="row" variant="quiet" onClick={cancel}>Cancel</Button>}
        {!config.connected && <span className="type-small">{config.connecting ? 'Connecting' : 'Not connected'}</span>}
      </span>
    </form>
  );
}
