import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, Clock3, FileCode2, ListTree, Pin, Wrench } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from '@/components/ui/dialog';
import { replyExcerpt } from '@/features/sessions/replyMarkers';
import { canPin, messageKey, type TurnSummary } from './nightTurns';
import type { ChatMsg } from './types';
import './night-conversation.css';

interface OutlineProps {
  above: ChatMsg[];
  messages: ChatMsg[];
  pins: Set<string>;
  onJump: (row: ChatMsg, at: number) => void;
  onOlder?: () => void;
  loading: boolean;
}

export function ChatOutline({ above, messages, pins, onJump, onOlder, loading }: OutlineProps) {
  const [open, setOpen] = useState(false);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const entries = useMemo(() => {
    if (!open) return [];
    return [...above, ...messages].flatMap((row, at) => {
      if (!canPin(row)) return [];
      const pinned = pins.has(messageKey(row));
      if (!pinned && (pinnedOnly || row.role !== 'user')) return [];
      return [{ row, pinned, at }];
    }).reverse();
  }, [above, messages, open, pinnedOnly, pins]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button type="button" className="shell-icon-button night-outline-trigger" aria-label="Prompts and pins" title="Prompts and pins">
          <ListTree size={16} /><span>Prompts</span>
          {pins.size > 0 && <b><Pin size={11} />{pins.size}</b>}
        </button>
      </DialogTrigger>
      <DialogContent className="night-outline">
        <DialogTitle>Prompts and pins</DialogTitle>
        <DialogDescription>Jump to a message in this chat. Pins stay on this browser.</DialogDescription>
        <div role="group" aria-label="Message list" className="night-outline-tabs">
          <button type="button" aria-pressed={!pinnedOnly} onClick={() => setPinnedOnly(false)}>Prompts and pins</button>
          <button type="button" aria-pressed={pinnedOnly} onClick={() => setPinnedOnly(true)}>Pinned · {pins.size}</button>
        </div>
        <div className="night-jumps">
          {entries.map(({ row, at, pinned }) => (
            <button type="button" key={messageKey(row)} onClick={() => { setOpen(false); onJump(row, at); }}>
              {pinned ? <Pin size={13} aria-label="Pinned" /> : <ChevronRight size={14} />}
              <span>{replyExcerpt(row.rawText) || (row.role === 'user' ? 'Attachment' : 'Reply')}</span>
              <time>{row.timestamp.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
            </button>
          ))}
          {!entries.length && <p>{pinnedOnly && !pins.size ? 'Pin a message from its header to find it here.' : 'No matches in loaded messages.'}</p>}
          {onOlder && <button type="button" disabled={loading} onClick={onOlder}>{loading ? 'Loading earlier messages…' : 'Load earlier messages'}</button>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function callsLabel(calls: number) {
  return calls + (calls === 1 ? ' tool call' : ' tool calls');
}

export function ActivityTimeline({ rowKey, calls, failed, names, reveal, children, onOpen, onRowsChange }: {
  rowKey: string; calls: number; failed: number; names: string[]; reveal: string | null; children: ReactNode; onOpen: () => void;
  onRowsChange: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (dismissed && dismissed !== reveal) setDismissed(null);
  const open = expanded || (reveal !== null && dismissed !== reveal);
  useLayoutEffect(() => { onRowsChange(); }, [open, onRowsChange]);
  return (
    <div className="night-activity">
      <button type="button" data-row-key={rowKey} aria-expanded={open} onClick={() => { onOpen(); setDismissed(open ? reveal : null); setExpanded(!open); }}>
        <ChevronRight size={14} aria-hidden="true" />
        <span>{calls ? callsLabel(calls) : 'Activity'}</span>
        <code>{names.join(' · ')}</code>
        {failed > 0 && <strong>{failed} failed</strong>}
      </button>
      {open && <div className="night-steps">{children}</div>}
    </div>
  );
}

export function ReplyStats({ turn }: { turn: TurnSummary }) {
  const tools = [...turn.names.entries()].map(([name, count]) => count > 1 ? name + ' ×' + count : name);
  const summary = <>
    {turn.elapsed && <span title="Time from prompt to reply"><Clock3 size={12} />{turn.elapsed}</span>}
    {turn.calls > 0 && <span><Wrench size={12} />{callsLabel(turn.calls)}</span>}
    {turn.files.length > 0 && <span><FileCode2 size={12} />{turn.files.length} {turn.files.length === 1 ? 'file' : 'files'}</span>}
    {turn.failed > 0 && <strong>{turn.failed} failed</strong>}
  </>;
  if (!tools.length && !turn.files.length) return <div className="night-stats">{summary}</div>;
  return (
    <details className="night-stats">
      <summary>{summary}<ChevronRight size={12} /></summary>
      <div>{tools.join(' · ')}{turn.files.map(path => <code key={path}>{path}</code>)}</div>
    </details>
  );
}
