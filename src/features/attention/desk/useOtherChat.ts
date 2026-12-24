/**
 * One chat, followed on its own, for the pane beside the Desk.
 *
 * The chat in the Chat view has a context of its own that keeps drafts, pages and recovery for it. Going
 * through that would change which chat is open there, so this reads the last turns of any chat and follows
 * its events for as long as it is shown. What the gateway recorded is the truth: the live frames only fill
 * the time until the run ends, and then the history is read again.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { readChatHistory } from '@/features/chat/operations/historyPaging';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import {
  appendActivityEntry, asAgentFrame, buildActivityLogEntry, classifyCommittedRow, classifyStreamEvent, describeToolResult, extractStreamDelta, markToolCompleted,
} from '@/features/chat/operations/streamEventHandler';
import { buildTurns } from '@/features/chat/transcript/turns';
import type { TranscriptRun } from '@/features/chat/transcript/run';
import type { ChatMsg } from '@/features/chat/types';
import { latestRetry, readRunRetry } from '@/lib/runRetry';
import type { GatewayEvent, RunRetry } from '@/types';
import { renderMarkdown } from '@/utils/helpers';

/** Turns on show. For more there is Open in Chat. */
export const TURNS = 20;
/** Entries of the first read. A chat with much work between its turns is read once more, further back. */
const ENTRIES = 120;
const MORE_ENTRIES = 400;
/** The end of a run comes as several events. They are answered with one read. */
const SETTLE_MS = 150;

interface Live {
  startedAt: number | null;
  raw: string;
  text: string;
  activity: ActivityLogEntry[];
  lastEventAt: number;
  retry: RunRetry | null;
}

const begun = (startedAt: number | null): Live => ({ startedAt, raw: '', text: '', activity: [], lastEventAt: 0, retry: null });

export interface OtherChat {
  messages: readonly ChatMsg[];
  run: TranscriptRun | null;
  /** The history was read, if only an empty one. */
  loaded: boolean;
  error: string | null;
  /** Reads it again, such as after a failure or a message. */
  reload: () => void;
}

const HISTORY_ENDS = new Set(['chat_final', 'chat_error', 'chat_aborted', 'lifecycle_end']);

/** The rows of the last turns, and whether they are all there are. */
export function lastTurns(rows: readonly ChatMsg[], count: number): { rows: readonly ChatMsg[]; enough: boolean } {
  const turns = buildTurns(rows);
  const first = turns.length > count ? turns[turns.length - count].rows[0] : undefined;
  return { rows: first ? rows.slice(rows.indexOf(first)) : rows, enough: turns.length >= count };
}

export function useOtherChat(sessionKey: string, active: boolean): OtherChat {
  const { rpc, subscribe, connectionState } = useGateway();
  const connected = connectionState === 'connected';
  const [messages, setMessages] = useState<readonly ChatMsg[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      let page = await readChatHistory({ rpc, sessionKey, limit: ENTRIES });
      let shown = lastTurns(processChatMessages(page.raw, { sessionKey }), TURNS);
      if (!page.complete && !shown.enough) {
        page = await readChatHistory({ rpc, sessionKey, limit: MORE_ENTRIES });
        shown = lastTurns(processChatMessages(page.raw, { sessionKey }), TURNS);
      }
      if (mine !== latest.current) return;
      const { active: going, run } = page.run;
      setMessages(shown.rows);
      setLoaded(true);
      setError(null);
      setLive((now) => {
        if (going === false) return null;
        if (!going && !now) return null;
        const base = now ?? begun(null);
        return {
          ...base,
          startedAt: run?.startedAt ?? base.startedAt,
          ...(run && !base.raw ? { raw: run.text, text: run.text } : {}),
          activity: base.activity.length > 0 ? base.activity : run?.activity ?? [],
        };
      });
    } catch (reason) {
      if (mine !== latest.current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [rpc, sessionKey]);

  // Read as it opens, and again when the line is back: what came meanwhile is not sent twice
  useEffect(() => {
    if (!active || !connected) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set when the gateway has answered
    void read();
    return () => {
      latest.current += 1;
      clearTimeout(timer.current);
    };
  }, [active, connected, read]);

  useEffect(() => {
    if (!active) return;
    const settle = () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void read(), SETTLE_MS);
    };
    return subscribe((event: GatewayEvent) => {
      const row = classifyCommittedRow(event);
      if (row) {
        if (row.sessionKey === sessionKey) settle();
        return;
      }
      const frame = classifyStreamEvent(asAgentFrame(event));
      if (!frame || frame.sessionKey !== sessionKey || frame.type === 'ignore') return;
      if (HISTORY_ENDS.has(frame.type)) {
        settle();
        return;
      }
      const at = Date.now();
      const retry = readRunRetry(event);
      setLive((now) => {
        const next = { ...(now ?? begun(at)), lastEventAt: at };
        if (retry) return { ...next, retry: latestRetry(next.retry, retry) };
        if (frame.type === 'chat_delta' && frame.chatPayload) {
          const delta = extractStreamDelta(frame.chatPayload, next.raw);
          return delta ? { ...next, raw: delta.text, text: delta.cleaned, retry: null } : next;
        }
        const { agentPayload } = frame;
        if (frame.type === 'agent_tool_start' && agentPayload) {
          const entry = buildActivityLogEntry(agentPayload);
          return entry ? { ...next, retry: null, activity: appendActivityEntry(next.activity, entry) } : next;
        }
        const id = agentPayload?.data?.toolCallId;
        if ((frame.type === 'agent_tool_result' || frame.type === 'tool_item_end') && id) {
          return { ...next, activity: markToolCompleted(next.activity, id, describeToolResult(agentPayload?.data)) };
        }
        return next;
      });
    });
  }, [active, subscribe, sessionKey, read]);

  const run = useMemo<TranscriptRun | null>(() => live && {
    startedAt: live.startedAt,
    stage: live.activity.some(({ phase }) => phase === 'running') ? 'tool_use' : live.text ? 'streaming' : 'thinking',
    stream: { html: live.text ? renderMarkdown(live.text) : '', text: live.text },
    text: live.text,
    activityLog: live.activity,
    lastEventAt: live.lastEventAt,
    retry: live.retry,
  }, [live]);
  const reload = useCallback(() => { void read(); }, [read]);
  return { messages, run, loaded, error, reload };
}
