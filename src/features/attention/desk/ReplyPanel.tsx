import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import { WordButton } from '@/components/ui/WordButton';
import { sanitizeHtml } from '@/lib/sanitize';
import { formatClock } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import { renderMarkdown } from '@/utils/helpers';
import type { InlineReply } from '../useInlineReplies';
import { useDeskEnv } from './deskEnv';

/** Longer than this a reply is cut on phones until Show all, so that nothing scrolls inside the page. */
const LONG_REPLY = { chars: 600, lines: 10 };

/** The words of a reply. They follow their end while they arrive, until somebody scrolls up to read. */
function ReplyBody({ text, working }: { text: string; working: boolean }) {
  const { compact } = useDeskEnv();
  const block = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const [all, setAll] = useState(false);
  const cut = compact && !all && (text.length > LONG_REPLY.chars || text.split('\n').length > LONG_REPLY.lines);
  useLayoutEffect(() => {
    const element = block.current;
    if (!compact && element && working && follows.current) element.scrollTop = element.scrollHeight;
  }, [text, working, compact]);
  return (
    <>
      <div
        ref={block}
        data-testid="inline-reply-body"
        className={cn('desk-reply-body msg-body', compact ? cut && 'max-h-64 overflow-hidden' : 'max-h-72 overflow-y-auto')}
        onScroll={({ currentTarget: el }) => { follows.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}
        dangerouslySetInnerHTML={{ __html: sanitizeHtml(renderMarkdown(text)) }}
      />
      {compact && (cut || all) && (
        <WordButton className="type-small" aria-expanded={all} onClick={() => setAll((value) => !value)}>{all ? 'Show less' : 'Show all'}</WordButton>
      )}
    </>
  );
}

/** A live region that is on the page before it speaks, so that its first words are heard too. */
function LiveText({ text }: { text: string }) {
  const spoken = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => { if (spoken.current) spoken.current.textContent = text; }, 50);
    return () => clearTimeout(timer);
  }, [text]);
  return <span ref={spoken} role="status" aria-live="polite" className="sr-only" />;
}

interface ReplyPanelProps {
  reply: InlineReply;
  name?: string;
  agentId?: string;
  onDismiss: () => void;
  className?: string;
}

/** What became of a message sent from the Desk: who answers, whether they still do, the words, and the way to the chat. */
export function ReplyPanel({ reply, name = 'The agent', agentId, onDismiss, className }: ReplyPanelProps) {
  const { showChat, chatOpen, person, compact } = useDeskEnv();
  const working = reply.status === 'working';
  const failed = reply.status === 'error';
  let state: ReactNode = null;
  if (working) state = <span className="text-live-text">{reply.text ? 'Writing' : 'Working'}</span>;
  else if (!failed && reply.endedAt !== undefined) state = <span>answered at {formatClock(reply.endedAt)}</span>;
  const open = !compact && chatOpen === reply.sessionKey;
  return (
    <div data-testid="inline-reply" className={cn('desk-reply', className)}>
      <div className="desk-reply-head type-small">
        <AgentKey size={22} decorative name={name} letters={person(agentId)?.letters} agentId={agentId} state={working ? 'live' : failed ? 'error' : 'off'} />
        <span className="type-card">{name}</span>
        {state}
        <LiveText text={working ? `${name} is ${reply.text ? 'writing' : 'working'}` : failed ? `${name} could not reply` : ''} />
        <span className="desk-reply-actions">
          <WordButton aria-label={open ? 'Hide the chat' : 'Show the chat'} onClick={() => showChat(reply.sessionKey)}>{open ? 'Hide' : 'Show'}</WordButton>
          {/* While it works too: a run that hangs would hold the box otherwise. The run goes on. */}
          <WordButton onClick={onDismiss}>Dismiss</WordButton>
        </span>
      </div>
      <p className="type-small truncate" title={reply.prompt}>You: {reply.prompt}</p>
      {reply.text && <ReplyBody text={reply.text} working={working} />}
      {reply.status === 'done' && !reply.text && <p className="type-small">It answered without words. The chat says more.</p>}
      {reply.error && <p role="alert" className="type-small text-red-text">{reply.error}</p>}
    </div>
  );
}
