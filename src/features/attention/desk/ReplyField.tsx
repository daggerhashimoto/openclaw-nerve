import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { useMentionMenu } from '@/hooks/useMentionMenu';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useAgents } from '@/features/sessions/useAgents';
import { MentionMenu } from '@/features/chat/box/MentionMenu';
import { PillText } from '@/features/chat/box/PillText';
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

  const agents = useAgents();
  const agentIds = useMemo(() => new Set(agents.map((agent) => agent.id.toLowerCase())), [agents]);
  const pendingCaret = useRef<number | null>(null);
  const mention = useMentionMenu({
    agents,
    read: () => ({
      text: draft,
      caret: input.current?.selectionStart ?? draft.length,
      caretEnd: input.current?.selectionEnd ?? draft.length,
    }),
    apply: ({ text, caret }) => {
      pendingCaret.current = caret;
      setDraft(text);
      input.current?.focus();
    },
  });
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const at = pendingCaret.current;
    pendingCaret.current = null;
    input.current?.setSelectionRange(at, at);
  }, [draft, input]);
  // Sending or cancelling clears the field, so the menu, and any query it had put away, go with it
  const { reset: resetMention } = mention;
  useEffect(() => {
    if (!draft) resetMention();
  }, [draft, resetMention]);
  const showMentionMenu = mention.open;
  useBackHandler(showMentionMenu, mention.dismiss);

  const cancel = () => {
    setDraft('');
    onClose?.();
  };
  // Escape puts the mention menu away first, and only then the field
  useEscapeWithin(form, cancel, Boolean(onClose) && !showMentionMenu);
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
      <span className="desk-field-wrap">
        <textarea
          ref={input}
          rows={1}
          value={draft}
          placeholder={words}
          aria-label={words}
          aria-autocomplete="list"
          aria-controls={showMentionMenu ? mention.id : undefined}
          aria-activedescendant={showMentionMenu ? `${mention.id}-${mention.selected}` : undefined}
          maxLength={20000}
          onChange={(event) => { setDraft(event.target.value); mention.sync(event.target.value, event.target.selectionStart ?? event.target.value.length); }}
          onSelect={(event) => mention.sync(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length)}
          onKeyDown={(event) => {
            if (!isComposing(event) && showMentionMenu && mention.handleKeyDown(event)) return;
            onKeyDown(event);
          }}
          className="desk-field"
          data-reply-field=""
        />
        <PillText text={draft} agentIds={agentIds} source={input} className="desk-field" />
        {showMentionMenu && <MentionMenu id={mention.id} options={mention.options} selected={mention.selected} onPick={mention.pick} />}
      </span>
      <span className="desk-buttons">
        <Button type="submit" size={main ? undefined : 'row'} variant={main ? 'main' : 'outline'} disabled={!canSend(config, sessionKey, busy, draft)}>Send</Button>
        {onClose && <Button size="row" variant="quiet" onClick={cancel}>Cancel</Button>}
        {!config.connected && <span className="type-small">{config.connecting ? 'Connecting' : 'Not connected'}</span>}
      </span>
    </form>
  );
}
