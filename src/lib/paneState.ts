/**
 * Lit pane states: Nerve's state vocabulary.
 *
 *   live      agent work in progress (running, streaming, a tool call underway)
 *   operator  the operator, or finished work waiting for the operator to look
 *   error     the run failed
 *   off       done or idle: the pane goes dark
 */
import { getSessionKey, type GranularAgentState, type Session } from '@/types';

export type PaneState = 'live' | 'operator' | 'error' | 'off';

interface PaneStateInput {
  running?: boolean;
  unread?: boolean;
  error?: boolean;
  /** The agent is blocked on a question for the operator (ask_user): it waits on you even while its run is open. */
  awaiting?: boolean;
}

/** Resolve the pane for a session or run: error beats a question waiting on you, then live, then unread. */
export function paneStateFor({ running, unread, error, awaiting }: PaneStateInput): PaneState {
  if (error) return 'error';
  if (awaiting) return 'operator';
  if (running) return 'live';
  if (unread) return 'operator';
  return 'off';
}

/** True when a granular state describes agent work in progress (thinking, streaming or a tool call). */
export function isGranularLive(state: GranularAgentState): boolean {
  return Boolean(state.toolName) || state.status === 'THINKING' || state.status === 'STREAMING';
}

/** What live work is doing right now: the agent thinks, writes, or has a tool call underway. */
export type PaneActivity = 'thinking' | 'streaming' | 'tool';

/**
 * The activity a granular state shows in a live pane. A tool call outranks the status around it;
 * a failed, finished or idle session has none, and its pane says so by colour alone.
 */
export function paneActivity(state: GranularAgentState | undefined): PaneActivity | null {
  if (!state || state.status === 'ERROR') return null;
  if (state.toolName) return 'tool';
  if (state.status === 'THINKING') return 'thinking';
  if (state.status === 'STREAMING') return 'streaming';
  return null;
}

/** Running test shared by the agents column, the status strip and the brand pane. */
export function isSessionRunning(session: Session, busy = false): boolean {
  return busy
    || session.state === 'running'
    || session.agentState === 'running'
    || Boolean(session.busy)
    || Boolean(session.processing)
    || session.status === 'running'
    || session.status === 'busy';
}

interface FleetActivityInput {
  sessions: readonly Session[];
  busyState?: Record<string, boolean>;
  unreadSessions?: Record<string, boolean>;
  /** Sessions whose agent waits on an ask_user answer. */
  awaitingSessions?: Record<string, boolean>;
  /** Granular status per session key; ERROR here makes the session a failure, never a runner. */
  agentStatus?: Record<string, GranularAgentState>;
  /** The open session is generating right now, even before the gateway reports it busy. */
  generating?: boolean;
  /** Key of the open session, so a generating session is not counted twice once the gateway agrees. */
  currentSessionKey?: string;
}

type SessionFlags = Pick<FleetActivityInput, 'busyState' | 'unreadSessions' | 'agentStatus' | 'awaitingSessions'>;

/**
 * One session's pane as the fleet sees it. When the gateway has reported a
 * granular status for the session it is authoritative, as on the session rows:
 * ERROR is red, DONE and IDLE are not running even while the session snapshot
 * still says so, and only live work lights the pane. Without one, the session's
 * own running flags decide. Unread work waits on the operator.
 */
export function sessionPaneState(session: Session, { busyState, unreadSessions, agentStatus, awaitingSessions }: SessionFlags): PaneState {
  const key = getSessionKey(session);
  const granular = agentStatus?.[key];
  const failed = granular?.status === 'ERROR';
  const running = granular ? isGranularLive(granular) : isSessionRunning(session, Boolean(busyState?.[key]));
  return paneStateFor({
    running: !failed && running,
    unread: Boolean(unreadSessions?.[key]),
    error: failed,
    awaiting: Boolean(awaitingSessions?.[key]),
  });
}

/**
 * The whole fleet in one pane: red while any run stands failed, live while any
 * agent works, operator while any finished work waits on the operator, otherwise off.
 */
export function fleetActivity(input: FleetActivityInput): PaneState {
  const { failed, running, waiting } = fleetCounts(input);
  if (failed > 0) return 'error';
  if (running > 0) return 'live';
  return waiting > 0 ? 'operator' : 'off';
}

/** The fleet in numbers: how many sessions exist, how many work, wait on the operator, or stand failed. */
export interface FleetCounts {
  total: number;
  running: number;
  waiting: number;
  failed: number;
}

export function fleetCounts({ sessions, busyState, unreadSessions, agentStatus, awaitingSessions, generating, currentSessionKey }: FleetActivityInput): FleetCounts {
  let running = 0;
  let waiting = 0;
  let failed = 0;
  let currentLive = false;
  for (const session of sessions) {
    const state = sessionPaneState(session, { busyState, unreadSessions, agentStatus, awaitingSessions });
    if (state === 'error') failed += 1;
    else if (state === 'live') running += 1;
    else if (state === 'operator') waiting += 1;
    if (state === 'live' && currentSessionKey && getSessionKey(session) === currentSessionKey) currentLive = true;
  }
  // The open session generating before the gateway says so is one more worker, unless it
  // is already counted (or, without a key to check, unless anything at all is counted).
  const currentAwaiting = Boolean(currentSessionKey && awaitingSessions?.[currentSessionKey]);
  if (generating && !currentAwaiting && !(currentSessionKey ? currentLive : running > 0)) running += 1;
  return { total: sessions.length, running, waiting, failed };
}

/** The fleet in words for the top bar: quiet when nothing is happening. */
export function fleetWords({ total, running, waiting, failed }: FleetCounts): string {
  if (total === 0) return 'No agents';
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} working`);
  if (waiting > 0) parts.push(`${waiting} waiting on you`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (parts.length === 0) return `${total} ${total === 1 ? 'agent' : 'agents'}, all quiet`;
  return parts.join(', ');
}

/** Plain-language name for a pane state, for labels and tooltips. */
export function paneStateLabel(state: PaneState): string {
  switch (state) {
    case 'live':
      return 'Running';
    case 'operator':
      return 'Waiting on you';
    case 'error':
      return 'Failed';
    default:
      return 'Idle';
  }
}

/** Name for a live pane that knows what the work is: Thinking, Writing or Running <tool>. */
export function paneActivityLabel(activity: PaneActivity | null, toolName?: string): string {
  switch (activity) {
    case 'thinking':
      return 'Thinking';
    case 'streaming':
      return 'Writing';
    case 'tool':
      return toolName ? `Running ${toolName}` : 'Running';
    default:
      return paneStateLabel('live');
  }
}
