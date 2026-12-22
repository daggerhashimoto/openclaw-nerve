/**
 * Prompting from the board: the docked Ask box (to the main agent's main session), the Reply
 * field on items that have a session, and the reply shown with either while it streams.
 */

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { nameHueStyle } from '@/lib/agentColors';
import { sanitizeHtml } from '@/lib/sanitize';
import { cn } from '@/lib/utils';
import { renderMarkdown } from '@/utils/helpers';
import { formatClock } from './briefCopy';
import { ActionError } from './AttentionActions';
import { TEXT_BUTTON, variantClass, type Variant } from './actionStyles';
import { useEscapeWithin } from './triage';
import {
  useInlineReply,
  useReplyBusy,
  type InlineReplies,
  type InlineReply,
  type ReplyOrigin,
} from './useInlineReplies';
import type { OpenTarget } from './types';

/** What the brief hands its surfaces to prompt with. */
export interface ReplyConfig {
  store: InlineReplies;
  connected: boolean;
  /** The socket is on its way up (every page load starts here); not an outage. */
  connecting: boolean;
  /** The display name of the agent a session belongs to, for items with no owner of their own. */
  nameOf?: (sessionKey: string) => string | undefined;
}

/** The board box grows to about eight lines, the Reply field to about five, then scrolls. */
const BOX_MAX_PX = 200;
const FIELD_MAX_PX = 128;

/**
 * A draft that sends on Enter and takes a newline on Shift+Enter, as the Chat input does
 * (Cmd or Ctrl+Enter also sends). The textarea grows with its text up to `maxPx`. With
 * `controlled` the draft lives with the caller (the board keeps drafts per item).
 */
function useComposer(
  maxPx: number,
  onSubmit: (text: string) => false | Promise<boolean>,
  controlled?: { draft: string; setDraft: (text: string) => void; read?: () => string },
  /** After an accepted send whose text is still the draft (a field closes then). */
  onAccepted?: () => void,
) {
  const [ownDraft, setOwnDraft] = useState('');
  const draft = controlled ? controlled.draft : ownDraft;
  const setDraft = controlled ? controlled.setDraft : setOwnDraft;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const hadDraftRef = useRef(draft.length > 0);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!draft) {
      if (hadDraftRef.current) {
        el.style.height = '';
        hadDraftRef.current = false;
      }
      return;
    }
    hadDraftRef.current = true;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  }, [draft, maxPx]);

  // The text goes once the gateway has it. A send it turns down keeps the text to try again (Send
  // is off while a send is out), and a draft typed in the meantime stays, with its field open.
  const submit = () => {
    const text = draft;
    const sending = onSubmit(text);
    if (!sending) return;
    void sending.then((accepted) => {
      // The caller's own copy says what the draft is now: this box may be gone by then (the board
      // moves it between the quiet card and the dock), and what it last held would be the sent text.
      const current = controlled?.read ? controlled.read() : draftRef.current;
      if (!accepted || current !== text) return;
      setDraft('');
      onAccepted?.();
    });
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Composition keys belong to the IME; acting on them sends half-typed text.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  return { draft, setDraft, inputRef, submit, onKeyDown };
}

/** A send is possible: connected, a target, text, and nothing in flight to that session. */
function canSend(config: ReplyConfig | undefined, sessionKey: string | undefined, busy: boolean, draft: string) {
  return Boolean(config?.connected && sessionKey && !busy && draft.trim());
}

/** False when the send cannot start; otherwise whether the gateway took it. */
function startSend(config: ReplyConfig | undefined, sessionKey: string | undefined, busy: boolean, text: string, origin: ReplyOrigin): false | Promise<boolean> {
  if (!config || !sessionKey || !canSend(config, sessionKey, busy, text)) return false;
  return config.store.send(sessionKey, text, origin);
}

export interface AskTarget {
  sessionKey: string;
  /** The bootstrap target before a healthy gateway lists its first session. */
  initial?: boolean;
  agentId?: string;
  /** The agent's display name, when it has one. */
  name?: string;
  hue?: string;
}

/**
 * The board's own input, docked at the bottom like the chat composer: one line that grows with
 * its text, sending to the chosen top-level agent's main session (main
 * by default, or any fleet agent when `targets` has more than one). Its reply shows above it,
 * so the input stays where the thumb is.
 */
export const AskBox = memo(function AskBox({
  config,
  target,
  targets,
  onSelectTarget,
  onRouteQuestion,
  ownerMissing = false,
  questionChanged = false,
  privateDraft = false,
  questionBusy = false,
  loading,
  compact,
  onOpen,
  warm = false,
  replying = false,
  draft: heldDraft,
  readDraft,
  onDraftChange,
}: {
  config: ReplyConfig;
  target: AskTarget | null;
  targets?: readonly AskTarget[];
  onSelectTarget?: (sessionKey: string) => void;
  ownerMissing?: boolean;
  questionChanged?: boolean;
  /** The text was typed for a private question that is not the one waiting now: it may only be cleared. */
  privateDraft?: boolean;
  questionBusy?: boolean;
  /** Routes typed messages into an open `ask_user` prompt for that session when one is waiting. */
  onRouteQuestion?: (sessionKey: string, text: string) => boolean;
  /** Sessions have not loaded yet, so there is no target to name. */
  loading: boolean;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
  /**
   * Nothing on the board asks for a decision (no Start here plate), so Send is the screen's one
   * warm control again (The One Warm Control Rule).
   */
  warm?: boolean;
  /** The target has a question waiting, so what is typed goes into its answer (onRouteQuestion). */
  replying?: boolean;
  /** The text, when the caller keeps it (the board moves the box between places and keeps it). */
  draft?: string;
  onDraftChange?: (text: string) => void;
  /** The caller's text as it is now, for a send that is answered after this box has moved. */
  readDraft?: () => string;
}) {
  const sessionKey = ownerMissing ? undefined : target?.sessionKey;
  const blocked = ownerMissing || questionChanged || privateDraft || questionBusy;
  const busy = useReplyBusy(config.store, sessionKey);
  const reply = useInlineReply(config.store, sessionKey, 'board');
  const { draft, setDraft, inputRef, submit, onKeyDown } = useComposer(
    BOX_MAX_PX,
    (text) => {
      if (blocked) return false;
      if (replying) {
        return Promise.resolve(Boolean(sessionKey && text.trim() && onRouteQuestion?.(sessionKey, text.trim())));
      }
      return startSend(config, sessionKey, busy, text, 'board');
    },
    heldDraft !== undefined && onDraftChange ? { draft: heldDraft, setDraft: onDraftChange, read: readDraft } : undefined,
  );
  // Send does what Enter does: text for a waiting question goes into its answer even while a reply
  // to this agent is still out; a second plain send waits for the first.
  const ready = !blocked && (replying && onRouteQuestion ? Boolean(sessionKey && draft.trim()) : canSend(config, sessionKey, busy, draft));
  const showPicker = Boolean(targets && (targets.length > 1 || ownerMissing) && onSelectTarget && target);

  const name = target?.name;
  const label = name ? `${replying ? 'Reply to' : 'Ask'} ${name}` : 'Ask the agent';
  const placeholder = `${label}...`;
  // The placeholder already names who is asked; the line speaks only when something is off.
  let status: string | null = null;
  if (!target) status = loading ? 'Loading agents' : 'No agent to ask yet';
  else if (!config.connected) status = config.connecting ? 'Connecting' : 'Not connected';
  else if (busy) status = name ? `Waiting for ${name}` : 'Waiting for the reply';

  return (
    <section aria-label="Ask the agent" className="flex min-w-0 flex-col gap-2">
      {blocked && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-[0.867rem] text-foreground">
          {ownerMissing
            ? `${name ?? target?.agentId ?? 'This agent'} is unavailable. Choose another agent to send this draft.`
            : questionChanged || privateDraft
              ? 'The question changed. Your draft is still here.'
              : 'Submitting the previous answer. Your draft is still here.'}
          {privateDraft ? (
            <button type="button" className="shell-chip max-sm:min-h-11" onClick={() => setDraft('')}>
              Clear private answer
            </button>
          ) : !ownerMissing && questionChanged && sessionKey && (
            <button type="button" className="shell-chip max-sm:min-h-11" onClick={() => onSelectTarget?.(sessionKey)}>
              {replying ? 'Use for this question' : 'Use as a new message'}
            </button>
          )}
        </div>
      )}
      {reply && (
        <ReplyPanel
          reply={reply}
          name={name}
          hue={target?.hue}
          compact={compact}
          onOpen={onOpen}
          onDismiss={() => config.store.dismiss(reply.sessionKey)}
          className="max-h-[40vh] overflow-y-auto"
        />
      )}
      {/* On phones the line stands on its own above the field, so the field keeps its width. */}
      {compact && status && <p className="m-0 text-[0.8rem] text-muted-foreground" role="status">{status}</p>}
      <form
        className="nerve-window-frame"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {/* Everything beside the field centers on its last line: on phones a 44px line box (the field's
            padding fills it), on desktop the controls' own margins. */}
        <div className="nerve-window flex items-end gap-2 rounded-[3px] py-1 pl-3 pr-1">
          <Pane state="off" size="sm" className={cn('nerve-window-pane shrink-0', compact ? 'mb-[16.5px]' : 'mb-3')} />
          {showPicker && (
            <label
              className={cn(
                'relative inline-flex shrink-0 items-center gap-1.5 rounded-[3px] border border-input bg-transparent px-2.5 transition-colors duration-[120ms] ease-[var(--switch-ease)] hover:bg-raised focus-within:border-ring focus-within:outline-1 focus-within:outline-ring',
                compact ? 'min-h-[2.933rem] max-w-[7.5rem]' : 'mb-1 h-[var(--row-unit)] max-w-[11rem]',
              )}
            >
              <span className="sr-only">Target agent</span>
              <span
                aria-hidden="true"
                className={cn(
                  'truncate font-display text-[0.8rem] font-semibold',
                  target!.hue ? 'name-hued' : 'text-foreground',
                )}
                style={nameHueStyle(target!.hue)}
              >
                {target!.name ?? target!.agentId ?? 'Agent'}
              </span>
              <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <select
                aria-label="Target agent"
                data-testid="attention-ask-target"
                value={ownerMissing ? '' : target!.sessionKey}
                onChange={(event) => onSelectTarget!(event.target.value)}
                className="absolute -inset-px cursor-pointer opacity-0"
              >
                {ownerMissing && <option value="" disabled>Choose an agent</option>}
                {targets!.map((candidate) => (
                  <option key={candidate.sessionKey} value={candidate.sessionKey}>
                    {candidate.name ?? candidate.agentId ?? candidate.sessionKey}
                  </option>
                ))}
              </select>
            </label>
          )}
          <textarea
            ref={inputRef}
            rows={1}
            value={draft}
            placeholder={placeholder}
            aria-label={label}
            data-ask-input=""
            maxLength={20000}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className={cn(
              // One line until the text needs more: focusing it moves nothing (the box grows with what is typed).
              'block min-w-0 flex-1 resize-none border-0 bg-transparent py-2 leading-[1.55] text-foreground outline-none placeholder:text-muted-foreground',
              // Phones get 16px so focusing the box does not zoom the page; the padding makes one line
              // exactly the 44px target, so the text sits on the controls' center.
              compact ? 'min-h-[2.933rem] py-[9.6px] text-[16px]' : 'text-[0.867rem]',
            )}
          />
          <span className={cn('flex shrink-0 items-center gap-2', !compact && 'mb-1')}>
            {!compact && status && <span className="text-[0.8rem] text-muted-foreground" role="status">{status}</span>}
            {!compact && !status && <kbd className="cockpit-kbd">Enter</kbd>}
            <button type="submit" disabled={!ready} data-warm={warm || undefined} className={cn(variantClass(warm ? 'primary' : 'outline', compact), 'w-auto')}>
              Send
            </button>
          </span>
        </div>
      </form>
    </section>
  );
});

/** The collapsed Reply on an item; it opens the field, as Request changes opens its note. */
export function ReplyButton({
  config,
  sessionKey,
  compact,
  onClick,
  label = 'Reply',
  expanded,
  hint,
  variant = 'text',
}: {
  config: ReplyConfig;
  sessionKey: string;
  compact: boolean;
  onClick: () => void;
  /** The Today digest says Nudge, or Ask <parent> for a finished subagent. */
  label?: string;
  /** The field it opens is open (it then closes it). */
  expanded?: boolean;
  /** A keycap hint after the label. */
  hint?: React.ReactNode;
  /** Text by default; the main action of an agent's question is an outline button, or the warm one on the plate. */
  variant?: Variant;
}) {
  const busy = useReplyBusy(config.store, sessionKey);
  return (
    <button
      type="button"
      disabled={busy}
      aria-expanded={expanded}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={variantClass(variant, compact)}
    >
      {label}
      {hint}
    </button>
  );
}

/**
 * The open Reply field on an item: sends into the item's own session, then closes. Escape and
 * Cancel close it without sending and drop the draft.
 */
export function ReplyField({
  config,
  sessionKey,
  name,
  compact,
  onClose,
  context,
  verb = 'Reply to',
  onSent,
  draft: draftProp,
  onDraftChange,
}: {
  config: ReplyConfig;
  sessionKey: string;
  name?: string;
  compact: boolean;
  onClose: () => void;
  /** A line sent ahead of the operator's text, so the agent knows what the message is about. */
  context?: string;
  /** Placeholder verb: "Reply to", "Nudge", "Ask". */
  verb?: string;
  onSent?: () => void;
  /** The draft, when the caller keeps it (with `onDraftChange`); otherwise the field keeps its own. */
  draft?: string;
  onDraftChange?: (text: string) => void;
}) {
  const busy = useReplyBusy(config.store, sessionKey);
  const formRef = useRef<HTMLFormElement>(null);
  const controlled = draftProp !== undefined && onDraftChange ? { draft: draftProp, setDraft: onDraftChange } : undefined;
  const { draft, setDraft, inputRef, submit, onKeyDown } = useComposer(FIELD_MAX_PX, (text) => {
    const message = context && text.trim() ? `${context}\n\n${text.trim()}` : text;
    const sending = startSend(config, sessionKey, busy, message, 'item');
    if (!sending) return false;
    // The reply shows where it was sent from at once; the field closes once the gateway has the
    // message, and stays open with the text when it turns it down or the text changed meanwhile.
    onSent?.();
    return sending;
  }, controlled, onClose);
  const ready = canSend(config, sessionKey, busy, draft);
  const placeholder = name ? `${verb} ${name}...` : `${verb} the agent...`;
  const cancel = () => {
    setDraft('');
    onClose();
  };
  useEscapeWithin(formRef, cancel);
  useEffect(() => {
    if (!compact) {
      inputRef.current?.focus();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [inputRef, compact]);

  return (
    <form
      ref={formRef}
      data-owns-escape=""
      className="relative z-10 flex w-full flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={inputRef}
        rows={1}
        value={draft}
        placeholder={placeholder}
        aria-label={placeholder.slice(0, -3)}
        maxLength={20000}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        className={cn(
          'cockpit-input block resize-none py-1.5! leading-[1.55]',
          compact ? 'min-h-[2.933rem]!' : 'min-h-[2.133rem]',
        )}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="submit" disabled={!ready} className={variantClass('outline', compact)}>
          Send
        </button>
        <button type="button" onClick={cancel} className={variantClass('text', compact)}>
          Cancel
        </button>
        {!config.connected && (
          <span className="text-[0.8rem] text-muted-foreground">{config.connecting ? 'Connecting' : 'Not connected'}</span>
        )}
      </div>
    </form>
  );
}

/** A reply this long is cut on phones until Show all, instead of scrolling inside the page. */
const LONG_REPLY_CHARS = 600;
const LONG_REPLY_LINES = 10;

function isLong(text: string): boolean {
  return text.length > LONG_REPLY_CHARS || text.split('\n').length > LONG_REPLY_LINES;
}

/**
 * The reply body: the assistant's markdown. On desktop it is capped in height and follows the
 * end while it streams; on phones it grows with the page, and a long one is cut until Show all.
 */
function ReplyBody({ text, working, compact }: { text: string; working: boolean; compact: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  // Follows the end until the operator scrolls up to read.
  const stick = useRef(true);
  const [showAll, setShowAll] = useState(false);
  const long = compact && isLong(text);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!compact && el && working && stick.current) el.scrollTop = el.scrollHeight;
  }, [text, working, compact]);

  const html = { __html: sanitizeHtml(renderMarkdown(text)) };
  if (compact) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <div
          data-testid="inline-reply-body"
          className={cn('msg-body text-[0.867rem]! leading-relaxed! text-foreground', long && !showAll && 'max-h-64 overflow-hidden')}
          dangerouslySetInnerHTML={html}
        />
        {long && (
          <button
            type="button"
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
            className={cn(TEXT_BUTTON, 'min-h-[2.933rem] self-start text-[0.8rem]')}
          >
            {showAll ? 'Show less' : 'Show all'}
          </button>
        )}
      </div>
    );
  }
  return (
    <div
      ref={ref}
      data-testid="inline-reply-body"
      onScroll={(event) => {
        const el = event.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className="msg-body max-h-72 overflow-y-auto text-[0.867rem]! leading-relaxed! text-foreground"
      dangerouslySetInnerHTML={html}
    />
  );
}

/**
 * A polite live region that is in the page before it speaks: it mounts empty and takes its text
 * a moment later, so the first state is announced too, then follows every change.
 */
function LiveText({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const id = setTimeout(() => {
      if (ref.current) ref.current.textContent = text;
    }, 50);
    return () => clearTimeout(id);
  }, [text]);
  return <span ref={ref} role="status" aria-live="polite" className="sr-only" />;
}

/** A reply under the box or an item: who, its state, what was asked, the text, and the way to Chat. */
export function ReplyPanel({
  reply,
  name,
  hue,
  compact,
  onOpen,
  onDismiss,
  className,
}: {
  reply: InlineReply;
  name?: string;
  hue?: string;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
  onDismiss: () => void;
  className?: string;
}) {
  const working = reply.status === 'working';
  const pane = working ? 'live' : reply.status === 'error' ? 'error' : 'off';
  let stateWord: React.ReactNode = null;
  if (working) stateWord = reply.text ? 'Writing' : 'Working';
  else if (reply.status === 'done' && reply.endedAt !== undefined) {
    stateWord = <>Replied at <span className="font-mono tabular">{formatClock(reply.endedAt)}</span></>;
  }

  const linkClass = cn(TEXT_BUTTON, 'text-[0.8rem]', compact && 'min-h-[2.933rem]');

  return (
    <div
      data-testid="inline-reply"
      className={cn('plate relative z-10 flex min-w-0 flex-col gap-1.5 px-3 py-2.5', className)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.8rem]">
        <Pane state={pane} size="sm" hue={pane === 'off' ? hue : undefined} label={reply.status === 'error' ? 'Failed' : undefined} />
        <span className={cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>
          {name ?? 'Agent'}
        </span>
        {stateWord && (
          <span className={working ? 'text-live-text' : 'text-muted-foreground'}>
            {stateWord}
          </span>
        )}
        {/* The finish is said by the board ("Kim replied"); this says the run while it lasts. */}
        <LiveText text={working ? `${name ?? 'The agent'} is ${reply.text ? 'writing' : 'working'}` : reply.status === 'error' ? `${name ?? 'The agent'} could not reply` : ''} />
        <span className="flex-1" />
        <button type="button" onClick={() => onOpen({ type: 'session', key: reply.sessionKey })} className={linkClass}>
          Open in chat
        </button>
        {/* Also while it works: a run that hangs would otherwise hold the box until a reload. The run goes on. */}
        <button type="button" onClick={onDismiss} className={linkClass}>
          Dismiss
        </button>
      </div>
      <p className="m-0 truncate text-[0.8rem] text-muted-foreground" title={reply.prompt}>
        {`You: ${reply.prompt}`}
      </p>
      {reply.text && <ReplyBody text={reply.text} working={working} compact={compact} />}
      {reply.status === 'done' && !reply.text && (
        <p className="m-0 text-[0.867rem] text-muted-foreground">No reply text. Open in chat to see the session.</p>
      )}
      {reply.error && <ActionError message={reply.error} />}
    </div>
  );
}

