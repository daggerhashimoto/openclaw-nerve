import { useState } from 'react';
import type { KanbanTask } from '@/features/kanban/types';
import { useCronRuns } from '@/features/workspace/hooks/useCronRuns';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { GranularAgentState, Session } from '@/types';
import { buildBoard, chatKeysToday } from '../buildBoard';
import { startOfLocalDay } from '../today/buildDay';
import { useToday } from '../today/useToday';
import { useAttentionSummaries } from '../useAttentionSummaries';
import { createInlineReplies } from '../useInlineReplies';
import { ChatsToday } from './ChatsToday';
import { DeskHead } from './DeskHead';
import { DoneToday } from './DoneToday';
import { InDesk } from './InDesk';
import { LIVE_SOURCES, NOW } from './testDay';
import { testEnv } from './testEnv';

const NAMES = new Map([['main', 'Atlas'], ['forge', 'Forge'], ['scout', 'Scout']]);
const PEOPLE = Object.fromEntries([...NAMES].map(([id, name]) => [id, { id, name, letters: name[0] }]));

export interface DayProps {
  rpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onOpen?: () => void;
  showChat?: (sessionKey: string) => void;
  active?: boolean;
  compact?: boolean;
  held?: boolean;
  offline?: boolean;
  now?: number;
  tasks?: KanbanTask[];
  crons?: CronJob[];
  sessions?: Session[];
  sources?: typeof LIVE_SOURCES;
  agentStatus?: Record<string, GranularAgentState>;
  busyState?: Record<string, boolean>;
  asked?: ReadonlySet<string>;
  sourcesReady?: boolean;
  /** Titles of failures that were marked as seen. */
  seen?: string[];
}

const NO_TASKS: KanbanTask[] = [];
const NO_CRONS: CronJob[] = [];
const NO_CHATS: Session[] = [];
const NOTHING = {};
const NO_QUESTIONS: never[] = [];

/** The day as the Desk hands it to its parts: the board, the summaries it asked for, and the runs. */
export function DayOnDesk({
  rpc = async () => ({}), onOpen = () => {}, showChat = () => {}, active = true, compact = false, held = false, offline = false, now = NOW,
  tasks = NO_TASKS, crons = NO_CRONS, sessions = NO_CHATS, sources = LIVE_SOURCES, agentStatus = NOTHING, busyState = NOTHING, asked,
  sourcesReady = true, seen: seenTitles = [],
}: DayProps) {
  const [store] = useState(() => createInlineReplies({ rpc, subscribe: () => () => {} } as Parameters<typeof createInlineReplies>[0]));
  const replies = { store, connected: true, connecting: false, nameOf: (key: string) => NAMES.get(key.split(':')[1]) };
  const cronRuns = useCronRuns({ active: true, crons, cronsStatus: sources.crons, dayStart: startOfLocalDay(now) });
  const keys = chatKeysToday(sessions, now);
  const summaries = useAttentionSummaries({ active: true, sessionKeys: keys, signal: '0' });
  const input = {
    now, lastLook: null, tasks, proposals: [], crons, cronRuns: cronRuns.runs, sessions, agentStatus, busyState, summaries, agentNames: NAMES,
    sources: { tasks: sources.tasks, proposals: sources.tasks, crons: sources.crons, sessions: sources.sessions },
  };
  const unseen = buildBoard({ ...input, seen: new Set() });
  const seen = new Set(unseen.lanes.failing.filter(({ title }) => seenTitles.includes(title)).map(({ key }) => key));
  const board = seen.size > 0 ? buildBoard({ ...input, seen }) : unseen;
  const today = useToday({
    active, compact, now, tasks, crons, sources, sessions, agentStatus, busyState, board, summaries, askedSummaries: asked ?? new Set(keys),
    cronRuns, agentNames: NAMES, replies, connected: true, offline, refreshSignal: 0, summarize: !compact, questions: NO_QUESTIONS, sourcesReady, held,
  });
  const env = testEnv({ compact, replies, onOpen, showChat, person: (id) => (id ? PEOPLE[id] : undefined) });
  return (
    <InDesk env={env}>
      <DeskHead
        now={now} sentence={today.sentence} since={null} onSince={() => {}} onSinceDone={() => {}} hidden={false} onHide={() => {}}
        asOf={undefined} reading={false} offline={offline} onRefresh={() => {}} keysOpen={false} onKeys={() => {}}
      />
      <DoneToday today={today} now={now} offline={offline}><ChatsToday today={today} now={now} /></DoneToday>
    </InDesk>
  );
}
