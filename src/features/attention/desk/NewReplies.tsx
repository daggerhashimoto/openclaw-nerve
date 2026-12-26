import { useMemo, useState } from 'react';
import { MailCheck } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useSessionContext } from '@/contexts/SessionContext';
import { pruneHiddenRows, useHiddenRows } from '@/features/sessions/hiddenRows';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { buildAgentSidebarTree, flattenAllTreeNodes } from '@/features/sessions/sessionTree';
import { formatDayClock } from '@/lib/timeWords';
import type { AttentionItem } from '../types';
import { useDeskEnv } from './deskEnv';

/** Rows in sight before Show all. */
const SHOWN = 3;

interface NewRepliesProps {
  now: number;
  /** Chats that stand above already, because they wait for an answer. */
  prompts: ReadonlySet<string>;
  decisions: readonly AttentionItem[];
  answered: ReadonlySet<string>;
}

/**
 * Chats with an answer nobody has read. It reads the marks the list of chats has; looking at the first
 * words here does not read a reply, only its chat or Mark as read does.
 */
export function NewReplies({ now, prompts, decisions, answered }: NewRepliesProps) {
  const { sessions, replyMarkers, markSessionRead } = useSessionContext();
  const { person, showChat } = useDeskEnv();
  const [hidden] = useHiddenRows();
  const [all, setAll] = useState(false);
  const listed = useMemo(
    () => flattenAllTreeNodes(pruneHiddenRows(buildAgentSidebarTree(sessions), hidden, undefined).visible),
    [sessions, hidden],
  );
  const above = new Set(prompts);
  for (const item of decisions) if (item.kind === 'ask' && !answered.has(item.key) && item.detail.sessionKey) above.add(item.detail.sessionKey);
  const unread = listed.flatMap(({ key }) => {
    const marker = replyMarkers?.get(key);
    return !marker || above.has(key) ? [] : [{ key, marker }];
  }).sort((a, b) => b.marker.received - a.marker.received);
  if (unread.length === 0) return null;
  return (
    <section className="desk-replies" aria-labelledby="desk-replies-title">
      <div className="desk-replies-head">
        <h2 id="desk-replies-title" className="type-card">New replies</h2>
        {unread.length > SHOWN && <WordButton aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${unread.length}`}</WordButton>}
      </div>
      <ul>
        {unread.slice(0, all ? undefined : SHOWN).map(({ key, marker }) => {
          const agent = person(getSessionAgentId(key) ?? undefined);
          const name = agent?.name ?? 'Agent';
          return (
            <li key={key} className="desk-reply-row">
              <button type="button" className="desk-reply-open" onClick={() => showChat(key)}>
                <AgentKey size={22} decorative name={name} letters={agent?.letters} agentId={agent?.id} state="off" />
                <span className="type-card">{name}</span>
                <span className="truncate">{marker.preview || 'Open the latest reply'}</span>
                <time className="type-mono" dateTime={new Date(marker.received).toISOString()}>{formatDayClock(marker.received, now)}</time>
              </button>
              <ToolButton icon={MailCheck} label={`Mark the reply from ${name} as read`} title="Mark as read" onClick={() => markSessionRead(key, marker)} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
