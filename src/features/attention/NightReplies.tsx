import { useMemo, useState } from 'react';
import { ChevronRight, MailCheck } from 'lucide-react';
import { useSessionContext } from '@/contexts/SessionContext';
import { useHiddenRows, pruneHiddenRows } from '@/features/sessions/hiddenRows';
import { buildAgentSidebarTree, flattenAllTreeNodes } from '@/features/sessions/sessionTree';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import type { AttentionItem, OpenTarget } from './types';

interface ReplyListProps {
  now: number;
  onOpen: (target: OpenTarget) => void;
  nameOf: (key: string) => string | undefined;
  hueFor: (agentId: string) => string | undefined;
  decisions: AttentionItem[];
  answered: ReadonlySet<string>;
  prompts: ReadonlySet<string>;
}

/** Desk reads the same ephemeral markers as chat. Looking at a preview never consumes one. */
export function NightReplies({ now, onOpen, nameOf, hueFor, decisions, answered, prompts }: ReplyListProps) {
  const { sessions, replyMarkers, markSessionRead } = useSessionContext();
  const [hidden] = useHiddenRows();
  const [all, setAll] = useState(false);
  const visible = useMemo(() => {
    const tree = buildAgentSidebarTree(sessions);
    return flattenAllTreeNodes(pruneHiddenRows(tree, hidden, undefined).visible);
  }, [sessions, hidden]);
  const occupied = new Set(prompts);
  for (const item of decisions) {
    if (item.kind === 'ask' && !answered.has(item.key) && item.detail.sessionKey) occupied.add(item.detail.sessionKey);
  }
  const unread = visible.flatMap(({ key }) => {
    const marker = replyMarkers?.get(key);
    return !marker || occupied.has(key) ? [] : [{ key, marker }];
  }).sort((a, b) => b.marker.received - a.marker.received);
  if (!unread.length) return null;
  return (
    <section className="desk-replies" aria-label="Unread replies">
      <div>
        <h2>Unread replies <span>{unread.length}</span></h2>
        {unread.length > 3 && <button type="button" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : 'Show all'}
        </button>}
      </div>
      {unread.slice(0, all ? undefined : 3).map(({ key, marker }) => {
        const id = getSessionAgentId(key);
        const hue = id && hueFor(id);
        const name = nameOf(key) ?? 'Agent';
        return (
          <div key={key}>
            <button type="button" className="desk-reply" onClick={() => onOpen({ type: 'session', key })}>
              <strong className={hue ? 'name-hued' : undefined} style={hue ? nameHueStyle(hue) : undefined}>{name}</strong>
              <time dateTime={new Date(marker.received).toISOString()}>{timeAgo(marker.received, now)}</time>
              <span>{marker.preview || 'Open latest reply'}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
            <button type="button" className="shell-icon-button" aria-label={'Mark reply from ' + name + ' as read'}
              title="Mark as read" onClick={() => markSessionRead(key, marker)}><MailCheck size={15} /></button>
          </div>
        );
      })}
    </section>
  );
}
