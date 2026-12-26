import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { SecretField } from '@/features/questions/SecretField';
import { useAgents } from '@/features/sessions/useAgents';
import { isComposing } from '@/lib/isComposing';
import { useMentionMenu } from '@/hooks/useMentionMenu';
import { useBackHandler } from '@/hooks/useBackHandler';
import { MentionMenu } from '@/features/chat/box/MentionMenu';
import { PillText } from '@/features/chat/box/PillText';
import { canSend, startSend } from '../replies';
import { useInlineReply, useReplyBusy } from '../useInlineReplies';
import type { AskTarget } from '../useAskBox';
import { Dictation } from './Dictation';
import { useDeskEnv } from './deskEnv';
import { ReplyPanel } from './ReplyPanel';
import { useSendField } from './useSendField';

interface AskBoxProps {
  /** The Desk is on screen, so the box may listen. */
  active: boolean;
  target: AskTarget | null;
  targets: readonly AskTarget[];
  onSelectTarget: (sessionKey: string) => void;
  /** The agent the draft was written for is gone. */
  ownerMissing: boolean;
  /** The question the draft was written for is gone, or another one waits now. */
  questionChanged: boolean;
  /** The draft was typed for a private question that does not wait any more: it may only be cleared. */
  privateDraft: boolean;
  /** An answer to the question is on its way. */
  questionBusy: boolean;
  /** Puts text into the open question of a chat; false when none takes it. */
  onRouteQuestion?: (sessionKey: string, text: string) => boolean;
  /** The agent waits for an answer, and the text goes into it. */
  replying: boolean;
  /** The words are private: they are masked, and nobody speaks them. */
  secret: boolean;
  draft: string;
  onDraftChange: (text: string) => void;
  readDraft: () => string;
  /** The agents are still being read. */
  loading: boolean;
  /** Nothing else on the page is blue. */
  main: boolean;
}

/** The box at the foot of the Desk: who, the words, the microphone, Send. The answer shows above it. */
export const AskBox = memo(function AskBox({
  active, target, targets, onSelectTarget, ownerMissing, questionChanged, privateDraft, questionBusy, onRouteQuestion, replying, secret,
  draft: heldDraft, onDraftChange, readDraft, loading, main,
}: AskBoxProps) {
  const { replies: config, person, compact } = useDeskEnv();
  const sessionKey = ownerMissing ? undefined : target?.sessionKey;
  // Mentions are references: every agent the app knows may be named, not only the ones a send reaches
  const agents = useAgents();
  const mentionIds = useMemo(() => new Set(agents.map((agent) => agent.id.toLowerCase())), [agents]);
  const blocked = ownerMissing || questionChanged || privateDraft || questionBusy;
  const busy = useReplyBusy(config.store, sessionKey);
  const reply = useInlineReply(config.store, sessionKey, 'board');
  const { draft, setDraft, input, submit, onKeyDown } = useSendField((text) => {
    if (blocked) return false;
    if (replying) return Promise.resolve(Boolean(sessionKey && text.trim() && onRouteQuestion?.(sessionKey, text.trim())));
    return startSend(config, sessionKey, busy, text, 'board');
  }, { draft: heldDraft, setDraft: onDraftChange, read: readDraft });
  const pendingCaret = useRef<number | null>(null);
  const mention = useMentionMenu({
    agents,
    read: () => ({
      text: readDraft(),
      caret: input.current?.selectionStart ?? readDraft().length,
      caretEnd: input.current?.selectionEnd ?? readDraft().length,
    }),
    apply: ({ text, caret }) => {
      input.current?.focus();
      // Completion can leave the words as they were, so the layout effect will not run for it
      if (text === readDraft()) {
        pendingCaret.current = null;
        input.current?.setSelectionRange(caret, caret);
        return;
      }
      pendingCaret.current = caret;
      setDraft(text);
    },
  });
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const at = pendingCaret.current;
    pendingCaret.current = null;
    input.current?.setSelectionRange(at, at);
  }, [draft, input]);
  // Sending clears the field, so the menu, and any query it had put away, go with it
  const { reset: resetMention } = mention;
  useEffect(() => {
    if (!draft) resetMention();
  }, [draft, resetMention]);
  const showMentionMenu = mention.open && !secret;
  useBackHandler(active && showMentionMenu, mention.dismiss);
  // An answer to a question goes out even while a message to the same agent is still being answered
  const words = draft.trim() || 'words';
  // Without words Send leads to the field. It is off only when nothing could be sent
  const ready = !blocked && (replying && onRouteQuestion ? Boolean(sessionKey) : canSend(config, sessionKey, busy, words));

  const [voiceError, setVoiceError] = useState<string | null>(null);
  const hear = useCallback((text: string) => {
    const before = readDraft();
    onDraftChange([before.trimEnd(), text].filter(Boolean).join(' '));
    input.current?.focus();
  }, [readDraft, onDraftChange, input]);

  const name = target?.name;
  const label = name ? `${replying ? 'Reply to' : 'Ask'} ${name}` : 'Ask the agent';
  let status: string | null = null;
  if (!target) status = loading ? 'Loading agents' : 'No agent to ask yet';
  else if (!config.connected) status = config.connecting ? 'Connecting' : 'Not connected';
  else if (busy) status = `Waiting for ${name ?? 'the answer'}`;

  const key = target && (
    <>
      <AgentKey size={22} decorative name={name ?? 'Agent'} letters={person(target.agentId)?.letters} agentId={target.agentId} />
      <span className="type-card">{name ?? 'Agent'}</span>
    </>
  );
  return (
    <section aria-label="Ask the agent" className="desk-ask-box">
      {blocked && (
        <p role="status" className="type-small">
          {ownerMissing
            ? `${name ?? 'This agent'} is not there any more. Pick another agent to send this to.`
            : questionBusy && !questionChanged && !privateDraft
              ? 'Your answer is on its way. What you wrote is still here.'
              : 'The question changed. Your draft is still here.'}
          {' '}
          {privateDraft
            ? <WordButton onClick={() => setDraft('')}>Clear the private answer</WordButton>
            : !ownerMissing && questionChanged && sessionKey && (
              <WordButton onClick={() => onSelectTarget(sessionKey)}>{replying ? 'Use it for this question' : 'Use it as a new message'}</WordButton>
            )}
        </p>
      )}
      {reply && <ReplyPanel reply={reply} name={target?.name} agentId={target?.agentId} onDismiss={() => config.store.dismiss(reply.sessionKey)} className="is-over" />}
      {voiceError && <p role="alert" className="type-small text-red-text">{voiceError}</p>}
      {compact && status && <p className="type-small" role="status">{status}</p>}
      <form className="surface-plate desk-ask-plate" data-line="field" onSubmit={(event) => {
        event.preventDefault();
        if (draft.trim()) submit();
        else input.current?.focus();
      }}>
        {targets.length > 1 || (ownerMissing && targets.length > 0) ? (
          <RecipientPicker label={label} selected={sessionKey} targets={targets} onPick={onSelectTarget}>{key}</RecipientPicker>
        ) : key && <span className="desk-ask-who">{key}</span>}
        {secret ? (
          <SecretField
            value={draft}
            onValue={setDraft}
            placeholder={label}
            aria-label={label}
            data-ask-input=""
            className="desk-ask-text"
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || isComposing(event)) return;
              event.preventDefault();
              if (!event.repeat) submit();
            }}
          />
        ) : (
          <span className="desk-ask-wrap">
            <textarea
              ref={input}
              rows={1}
              value={draft}
              placeholder={replying || compact ? label : 'What should happen next?'}
              aria-label={label}
              aria-autocomplete="list"
              aria-controls={showMentionMenu ? mention.id : undefined}
              aria-activedescendant={showMentionMenu ? `${mention.id}-${mention.selected}` : undefined}
              data-ask-input=""
              maxLength={20000}
              onChange={(event) => { setDraft(event.target.value); mention.sync(event.target.value, event.target.selectionStart ?? event.target.value.length); }}
              onSelect={(event) => mention.sync(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length)}
              onKeyDown={(event) => {
                if (!isComposing(event) && showMentionMenu && mention.handleKeyDown(event)) return;
                onKeyDown(event);
              }}
              className="desk-ask-text"
            />
            <PillText text={draft} agentIds={mentionIds} source={input} className="desk-ask-text" />
            {showMentionMenu && <MentionMenu id={mention.id} options={mention.options} selected={mention.selected} onPick={mention.pick} />}
          </span>
        )}
        {!compact && status && <span className="type-small whitespace-nowrap" role="status">{status}</span>}
        {active && target && !secret && <Dictation onText={hear} onError={setVoiceError} agentName={name ?? 'Agent'} room={target.sessionKey} disabled={blocked} />}
        <Button type="submit" size="row" variant={main ? 'main' : 'outline'} disabled={!ready} className="desk-ask-send">Send</Button>
      </form>
    </section>
  );
});

interface RecipientPickerProps {
  label: string;
  children: ReactNode;
  selected?: string;
  targets: readonly AskTarget[];
  onPick: (sessionKey: string) => void;
}

/** The search and its cursor never change the owner of the draft. Only a click or Enter does. */
function RecipientPicker({ label, children, selected, targets, onPick }: RecipientPickerProps) {
  const { person } = useDeskEnv();
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const highlighted = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string>();
  const open = query !== null;
  const needle = query?.trim().toLowerCase();
  const matches = !open ? [] : !needle ? targets : targets.filter(({ name, agentId, sessionKey }) =>
    (name ?? agentId ?? sessionKey).toLowerCase().includes(needle) || agentId?.toLowerCase().includes(needle));
  const wanted = cursor ?? (needle ? undefined : selected);
  const index = Math.max(0, matches.findIndex((target) => target.sessionKey === wanted));
  const current = matches[index]?.sessionKey;
  useEffect(() => {
    highlighted.current?.scrollIntoView?.({ block: 'nearest' });
  }, [index, current]);

  const filter = (text: string | null) => {
    setQuery(text);
    setCursor(undefined);
  };
  const pick = (key: string) => {
    filter(null);
    onPick(key);
  };

  return (
    <Popover open={open} onOpenChange={(next) => filter(next ? '' : null)}>
      <PopoverTrigger>
        <button
          type="button" data-word="" className="tool desk-ask-who" aria-label={`${label}, change agent`} data-testid="attention-ask-target"
          onKeyDown={(event) => {
            if (isComposing(event) || event.ctrlKey || event.altKey || event.metaKey) return;
            const typed = event.key.length === 1 && event.key !== ' ';
            if (!typed && !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) filter(typed ? event.key : '');
          }}
        >
          {children}<ChevronDown aria-hidden="true" className="desk-ask-chevron" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top" aria-label="Change agent" className="flex w-[19rem] flex-col gap-[0.3333rem] overflow-hidden"
        onOpenAutoFocus={(event) => { event.preventDefault(); field.current?.focus(); }}
        onEscapeKeyDown={(event) => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
      >
        <Input
          ref={field} icon={Search} className="shrink-0" placeholder="Search agents" aria-label="Search agents"
          role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={current ? `${listId}-${index}` : undefined}
          autoComplete="off" spellCheck={false} value={query ?? ''} onChange={(event) => filter(event.target.value)}
          end={query && <ToolButton icon={X} label="Clear agent search" onClick={() => { filter(''); field.current?.focus(); }} />}
          onKeyDown={(event) => {
            if (isComposing(event)) return;
            const { key } = event;
            if (key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              if (current && !event.repeat) pick(current);
            } else if (key === 'ArrowDown' || key === 'ArrowUp') {
              event.preventDefault();
              event.stopPropagation();
              const next = index + (key === 'ArrowDown' ? 1 : -1);
              if (matches[next]) setCursor(matches[next].sessionKey);
            } else if (!query && (key === 'Home' || key === 'End')) {
              event.preventDefault();
              setCursor(matches[key === 'Home' ? 0 : matches.length - 1]?.sessionKey);
            }
          }}
        />
        <div role="listbox" id={listId} aria-label="Who gets it" className="min-h-0 overflow-y-auto overscroll-contain">
          {matches.map(({ sessionKey, agentId, name }, i) => {
            const recipient = name ?? agentId ?? sessionKey;
            const id = agentId && agentId.toLowerCase() !== recipient.toLowerCase() ? agentId : undefined;
            return (
              <button
                key={sessionKey} type="button" role="option" tabIndex={-1} className="menu-item"
                id={`${listId}-${i}`} ref={i === index ? highlighted : undefined}
                aria-label={recipient} aria-description={id} aria-selected={sessionKey === selected}
                data-highlighted={i === index ? '' : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(sessionKey)}
              >
                <AgentKey size={22} name={recipient} letters={person(agentId)?.letters} agentId={agentId} decorative />
                <span className="truncate">{recipient}</span>
                {id && <span className="menu-item-side type-small truncate">{id}</span>}
              </button>
            );
          })}
        </div>
        {!matches.length && <p role="status" className="menu-label type-small">No matching agents</p>}
      </PopoverContent>
    </Popover>
  );
}
