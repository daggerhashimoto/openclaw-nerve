import { useState, type ReactNode } from 'react';
import { ArrowRight, Check, Copy, Pin } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { nameHueStyle } from '@/lib/agentColors';
import { cn } from '@/lib/utils';
import { SearchHighlight } from './components/SearchHighlight';
import { agentMessageGist, agentMessageText, isLongAgentMessage } from './agentMessages';
import type { ChatMsg } from './types';

export interface PartyView {
  name: string;
  hue?: string;
  chat?: string;
}

interface AgentMessageBubbleProps {
  msg: ChatMsg;
  from: PartyView;
  to: PartyView;
  isCollapsed: boolean;
  onToggle: () => void;
  /** Opens the other agent's chat; left out when that chat is gone. */
  onOpenChat?: () => void;
  pinned?: boolean;
  onPin?: () => void;
  searchQuery?: string;
  isCurrentMatch?: boolean;
  /** The message as markdown, with its images and files. */
  children: ReactNode;
}

const linkClass =
  'cursor-pointer rounded-sm underline underline-offset-2 transition-colors duration-[120ms] hover:text-foreground max-sm:min-h-[44px]';

/** What a sent message came to when the call reported a problem. */
const OUTCOME = {
  no: { label: 'Not delivered', tone: 'text-destructive' },
  unknown: { label: 'Delivery unknown', tone: 'text-operator-text' },
  yes: { label: 'No answer', tone: 'text-muted-foreground' },
};

function PartyName({ party, sender }: { party: PartyView; sender?: boolean }) {
  return (
    <span className={cn('min-w-0 truncate', sender && 'shrink-0 max-w-[55%]')}>
      <span className={cn('font-display', sender ? 'font-semibold' : 'font-medium', party.hue ? 'name-hued' : 'text-foreground')}
        style={nameHueStyle(party.hue)}>{party.name}</span>
      {party.chat && <span className="text-[0.8rem] text-muted-foreground"> · {party.chat}</span>}
    </span>
  );
}

/**
 * A message between two agents: a neutral plate that names both ends. The operator's turns sit on a
 * warm plate and the chat's own agent on none, so the three read apart before a word is read.
 */
export function AgentMessageBubble({
  msg, from, to, isCollapsed, onToggle, onOpenChat, pinned, onPin, searchQuery, isCurrentMatch, children,
}: AgentMessageBubbleProps) {
  const [copied, setCopied] = useState(false);
  const { direction, summary, problem, reply } = msg.agentMessage!;
  const other = direction === 'received' ? from : to;
  const time = msg.timestamp.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const outcome = problem && OUTCOME[problem.arrived];

  const spoken = (party: PartyView) => [party.name, party.chat].filter(Boolean).join(', ');
  const label = [`${spoken(from)} to ${spoken(to)}`, time, outcome?.label].filter(Boolean).join(', ');

  // Search opens the row it stops at. Words only the summary has stay in view above the message.
  const holds = (words?: string) => Boolean(searchQuery?.trim() && words?.toLowerCase().includes(searchQuery.toLowerCase()));
  const foundInSummary = holds(summary) && !holds(agentMessageText(msg)) && !holds(reply);

  async function copy() {
    try {
      await navigator.clipboard.writeText(agentMessageText(msg));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.warn('Clipboard copy failed', err);
    }
  }

  return (
    <div data-agent-message={direction} className={cn(
      'group msg msg-agent relative max-w-full break-words pb-1 pl-6 pt-2',
      isCurrentMatch && 'rounded-[3px] ring-1 ring-operator/60 ring-offset-4 ring-offset-background',
    )}>
      <div className="plate w-full max-w-[var(--reading-measure)] px-3 pb-2 pt-0.5">
        <div className="flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 text-[0.867rem]">
          <button type="button" aria-label={label} aria-expanded={!isCollapsed} onClick={onToggle}
            className="flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2 rounded-sm text-left max-sm:min-h-[44px]">
            <Pane state={problem?.arrived === 'no' ? 'error' : 'off'} size="sm" className="absolute left-0 sm:top-[1.1rem]" hue={from.hue} />
            <span className="flex min-w-0 items-center gap-1.5">
              <PartyName party={from} sender />
              <ArrowRight size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <PartyName party={to} />
            </span>
            <span className="shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground">
              {time}
            </span>
            {outcome && <span className={cn('shrink-0 text-[0.8rem]', outcome.tone)}>{outcome.label}</span>}
          </button>
          {onPin && (
            <button type="button" onClick={onPin} className="night-pin" aria-pressed={pinned}
              title={pinned ? 'Unpin message' : 'Pin message'} aria-label={pinned ? 'Unpin message' : 'Pin message'}>
              <Pin size={13} fill={pinned ? 'currentColor' : 'none'} />
            </button>
          )}
          <button type="button" onClick={copy} aria-label="Copy message to clipboard"
            className="hidden h-6 shrink-0 items-center gap-1 rounded-[3px] px-1.5 text-[0.8rem] text-muted-foreground opacity-0 transition-[opacity,color,background-color] duration-[120ms] hover:bg-raised hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 sm:inline-flex">
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        {(isCollapsed || foundInSummary) && (
          <p className="m-0 mt-0.5 text-[1rem] leading-[1.6] text-foreground [overflow-wrap:anywhere]">
            <SearchHighlight text={agentMessageGist(msg)} query={searchQuery} />
          </p>
        )}
        {!isCollapsed && <div className="msg-content relative mt-0.5">{children}</div>}
        {problem && (
          <p className="m-0 mt-1.5 text-[0.8rem] text-muted-foreground [overflow-wrap:anywhere]">
            <SearchHighlight text={problem.reason} query={searchQuery} />
          </p>
        )}
        {!isCollapsed && reply && (
          <div className="mt-2 border-t border-border pt-2">
            <p className="m-0 mb-1 text-[0.8rem] text-muted-foreground">{to.name} answered</p>
            <p className="m-0 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"><SearchHighlight text={reply} query={searchQuery} /></p>
          </div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-4 text-[0.8rem] text-muted-foreground">
          {(isCollapsed || isLongAgentMessage(msg)) && (
            <button type="button" className={linkClass} onClick={onToggle}>{isCollapsed ? 'Show message' : 'Show less'}</button>
          )}
          {onOpenChat && <button type="button" className={linkClass} onClick={onOpenChat}>Open {other.name}’s chat</button>}
        </div>
      </div>
    </div>
  );
}
