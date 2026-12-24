import { NewTag, SummaryShimmer } from '../textBits';
import { formatClock } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import { channelName } from '../sessionNames';
import { gistShimmerWidth } from '../summaryShimmer';
import { firstSentence, type ChatRow } from '../today/buildDay';
import { dayWord } from '../today/dayHeading';
import type { Today } from '../today/useToday';
import { Fold } from './Fold';
import { WhatHappened } from './ItemDetails';
import { idOf } from './ids';
import { ShowChat } from './ShowChat';
import { useWriteTo } from './useWriteTo';

const ENDED: Record<string, string> = { timeout: 'Timed out', killed: 'Stopped', interrupted: 'Interrupted', failed: 'Failed' };

/** One chat: its name, what it was about, and when it last moved. The chats it started stand under it. */
function Chat({ row, depth, today }: { row: ChatRow; depth: number; today: Today }) {
  const key = `chat:${row.key}`;
  const open = today.expanded.has(key);
  const write = useWriteTo({ rowKey: key, target: row.target, today });
  const summary = today.summaryOf(row.key);
  const awaited = today.awaited(row.key);
  const { end } = row;
  const gist = summary?.text ? firstSentence(summary.text) : end?.error;
  const channel = row.channel && !row.title.toLowerCase().includes(row.channel.toLowerCase()) ? channelName(row.channel) : undefined;
  return (
    <>
      <li data-testid="today-chat-row" data-agent={row.agentId} data-at={row.lastActivity} style={depth > 0 ? { marginInlineStart: `calc(${20 * depth} * var(--u))` } : undefined}>
        <button type="button" data-testid="today-chat" aria-expanded={open} aria-controls={open ? idOf('chat', row.key) : undefined} className="desk-line" onClick={() => today.toggle(key)}>
          <span className="desk-line-time type-mono">{formatClock(row.lastActivity)}</span>
          <span className="desk-line-title">
            <span className="text-heading">{row.title}</span>
            {today.late.has(row.key) && <> <NewTag /></>}
            {!open && gist && <span data-testid="today-gist" className={cn('desk-gist', !summary?.text && 'text-red-text')}>{gist}</span>}
            {!open && !gist && awaited && <SummaryShimmer className="desk-gist" widths={[gistShimmerWidth(row.key)]} />}
          </span>
          <span className="type-small whitespace-nowrap">{end ? `${ENDED[end.status] ?? 'Finished'} ${formatClock(end.at)}` : channel}</span>
        </button>
        {open && (
          <div id={idOf('chat', row.key)} data-testid="today-row-detail" className="desk-line-detail">
            {end?.error && <p className="desk-error text-red-text">{end.error}</p>}
            <WhatHappened summary={summary} awaiting={awaited} />
            <div className="desk-buttons">
              {write.word}
              <ShowChat sessionKey={row.key} size="row" />
            </div>
            {write.field}
          </div>
        )}
        {write.panel}
      </li>
      {row.children.map((child) => <Chat key={child.key} row={child} depth={depth + 1} today={today} />)}
      {row.finished.length > 0 && <FinishedRuns row={row} depth={depth + 1} today={today} />}
    </>
  );
}

/** The runs of a chat that went well, as one line that opens to them. */
function FinishedRuns({ row, depth, today }: { row: ChatRow; depth: number; today: Today }) {
  const key = `runs:${row.key}`;
  const open = today.expanded.has(key);
  const runs = row.finished;
  return (
    <>
      <li data-testid="today-finished-runs" style={{ marginInlineStart: `calc(${20 * depth} * var(--u))` }}>
        <button type="button" aria-expanded={open} className="desk-line" onClick={() => today.toggle(key)}>
          <span className="desk-line-time type-mono">{formatClock(runs[0].end?.at ?? runs[0].lastActivity)}</span>
          <span className="desk-line-title text-muted-foreground">{runs.length} {runs.length === 1 ? 'run' : 'runs'} finished</span>
        </button>
      </li>
      {open && runs.map((run) => <Chat key={run.key} row={run} depth={depth} today={today} />)}
    </>
  );
}

/** The day's chats that neither wait, fail nor work, folded to their count. */
export function ChatsToday({ today, now }: { today: Today; now: number }) {
  const { chats, chatCount, sections } = today;
  if (chatCount === 0) return null;
  return (
    <Fold id="today-earlier" testId="today-earlier" label={`Chats ${dayWord(now).lower}, ${chatCount}`} open={sections.open.earlier} onToggle={() => sections.toggle('earlier')}>
      <ul>{chats.map((row) => <Chat key={row.key} row={row} depth={0} today={today} />)}</ul>
    </Fold>
  );
}
