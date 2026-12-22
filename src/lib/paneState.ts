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

const TERMINAL_SESSION_STATUSES = new Set(['done', 'failed', 'error', 'interrupted', 'killed', 'timeout']);
const FAILED_SESSION_STATUSES = new Set(['failed', 'error', 'timeout']);

function normalizedSessionStatus(session: Session): string | undefined {
  return typeof session.status === 'string' ? session.status.toLowerCase() : undefined;
}

function isTerminalSessionStatus(session: Session): boolean {
  const status = normalizedSessionStatus(session);
  return status !== undefined && TERMINAL_SESSION_STATUSES.has(status);
}

function isFailedSessionStatus(session: Session): boolean {
  const status = normalizedSessionStatus(session);
  return status !== undefined && FAILED_SESSION_STATUSES.has(status) && session.abortedLastRun !== true
    // The gateway keeps this one to itself, for example because another run answers in its place.
    && session.suppressErrorNotice !== true;
}

/** Running test shared by the agents column, the status strip and the brand pane. */
export function isSessionRunning(session: Session, busy = false): boolean {
  if (busy) return true;
  if (isTerminalSessionStatus(session)) return false;
  return session.state === 'running'
    || session.agentState === 'running'
    || Boolean(session.busy)
    || Boolean(session.processing)
    || session.status === 'running'
    || session.status === 'busy';
}

/**
 * The one test for "this session is working", shared by the fleet words, the Attention board,
 * its Agents strip and the Today digest. A granular status from the gateway is authoritative:
 * ERROR is never working, live work is, and DONE or IDLE is not even while the snapshot still
 * says running. Without one, a terminal session status beats stale snapshot flags (busy or
 * hasActiveRun); otherwise the session's own run fields decide.
 */
export function isSessionLive(
  session: Session,
  busyState?: Record<string, boolean>,
  agentStatus?: Record<string, GranularAgentState>,
): boolean {
  const key = getSessionKey(session);
  const granular = agentStatus?.[key];
  if (granular) return granular.status !== 'ERROR' && isGranularLive(granular);
  if (busyState?.[key]) return !isFailedSessionStatus(session);
  if (isTerminalSessionStatus(session)) return false;
  return isSessionRunning(session)
    || Boolean(session.hasActiveRun)
    || session.status === 'queued';
}

/**
 * When the run a session has going began, as the gateway recorded it, or undefined when its row
 * does not say. The gateway writes a run's start and clears the end before it as the run begins, so
 * a row whose end is not before its start still holds the run before: it was read too early, or the
 * new run waits for its turn.
 */
export function runStart(session: Pick<Session, 'startedAt' | 'endedAt'>): number | undefined {
  const { startedAt, endedAt } = session;
  return startedAt !== undefined && (endedAt === undefined || endedAt < startedAt) ? startedAt : undefined;
}

/** The live error and the recorded end of one run come from two clocks, this page's and the gateway's. */
const CLOCK_LEEWAY_MS = 60_000;

/** How the last run of a session ended. */
export interface RunEnd {
  /** The end the gateway recorded, or when this page saw it. */
  at?: number;
  /** When that run began, if its row says. */
  startedAt?: number;
  /** done, failed, timeout, killed or interrupted. */
  status: string;
  /**
   * The run failed or timed out. A run stopped or interrupted is finished, whatever error text it
   * left: OpenClaw itself reads those as stopped, and the operator's own Stop must never come back
   * as a failure.
   */
  failed: boolean;
}

/**
 * The one reading of how a session's last run ended, shared by the Desk, Today, the agents column
 * and the status bar. Null while it works, or when nothing says it ended.
 *
 * What the gateway recorded decides, so a page that loads afterwards says the same as one that
 * watched. A failure only this page saw counts beside a record of success, or none, or of an earlier
 * end: a message turned down before its run began leaves the record of the run before it.
 */
export function lastRunEnd(
  session: Session,
  busyState?: Record<string, boolean>,
  agentStatus?: Record<string, GranularAgentState>,
): RunEnd | null {
  if (isSessionLive(session, busyState, agentStatus)) return null;
  const seen = agentStatus?.[getSessionKey(session)];
  const status = isTerminalSessionStatus(session) ? normalizedSessionStatus(session) : undefined;
  const later = seen !== undefined && session.endedAt !== undefined && seen.since > session.endedAt + CLOCK_LEEWAY_MS;
  if (seen?.status === 'ERROR' && (status === undefined || status === 'done' || later)) {
    return { at: seen.since, startedAt: runStart(session), status: 'failed', failed: true };
  }
  if (status !== undefined) {
    return { at: session.endedAt ?? session.updatedAt, startedAt: session.startedAt, status, failed: isFailedSessionStatus(session) };
  }
  return seen?.status === 'DONE' ? { at: seen.since, startedAt: runStart(session), status: 'done', failed: false } : null;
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
 * granular status for the session it decides what runs, as on the session rows:
 * DONE and IDLE are not running even while the session snapshot still says so,
 * and only live work lights the pane. Without one, the session's own running
 * flags decide. A last run that failed is red ({@link lastRunEnd}). Unread work
 * waits on the operator.
 */
export function sessionPaneState(session: Session, { busyState, unreadSessions, agentStatus, awaitingSessions }: SessionFlags): PaneState {
  const key = getSessionKey(session);
  return paneStateFor({
    running: isSessionLive(session, busyState, agentStatus),
    unread: Boolean(unreadSessions?.[key]),
    error: lastRunEnd(session, busyState, agentStatus)?.failed,
    awaiting: Boolean(awaitingSessions?.[key]),
  });
}

/**
 * The whole fleet in one pane: red while any run stands failed, live while any
 * agent works, operator while any finished work waits on the operator, otherwise off.
 */
export function fleetActivity(input: FleetActivityInput): PaneState {
  return fleetPane(fleetCounts(input));
}

/** The pane for fleet counts, from whichever source counted them. */
export function fleetPane({ failed, running, waiting }: Pick<FleetCounts, 'failed' | 'running' | 'waiting'>): PaneState {
  if (failed > 0) return 'error';
  if (running > 0) return 'live';
  return waiting > 0 ? 'operator' : 'off';
}

/** The fleet in numbers: how many agents there are, and how many work, wait on the operator, or stand failed. */
export interface FleetCounts {
  total: number;
  running: number;
  waiting: number;
  failed: number;
}

/** `agent:<id>:...` to its agent id; any other key is its own family. */
function familyOf(key: string): string {
  const match = /^agent:([^:]+):/.exec(key);
  return match ? match[1] : key;
}

/**
 * The fleet by agent, for the top bar: an agent counts once however many sessions it has. An
 * agent with a failed run is failed, else working while any of its sessions works (the open
 * session generating counts before the gateway says so), else waiting while any of its finished
 * work is unread. The top bar shows the Desk's own counts instead once they are known, on every
 * view (see `useBoardFleet`), so its words match the Desk's heading. This count stands in only
 * while no board count is known yet: the first moments after a load, or a board that has never
 * been read. Once one is known, the last one stands through a later read that fails.
 */
export function fleetCounts({ sessions, busyState, unreadSessions, agentStatus, awaitingSessions, generating, currentSessionKey }: FleetActivityInput): FleetCounts {
  const families = new Map<string, PaneState>();
  const rank: Record<PaneState, number> = { error: 3, live: 2, operator: 1, off: 0 };
  const note = (family: string, state: PaneState) => {
    const before = families.get(family);
    if (before === undefined || rank[state] > rank[before]) families.set(family, state);
  };
  for (const session of sessions) {
    const key = getSessionKey(session);
    note(familyOf(key), sessionPaneState(session, { busyState, unreadSessions, agentStatus, awaitingSessions }));
  }
  // An open session blocked on an ask_user answer waits on you rather than working.
  const currentAwaiting = Boolean(currentSessionKey && awaitingSessions?.[currentSessionKey]);
  if (generating && !currentAwaiting) {
    // The open session generating is its agent working, unless that agent already failed.
    const family = currentSessionKey ? familyOf(currentSessionKey) : [...families.keys()][0];
    if (family !== undefined && families.get(family) !== 'error') families.set(family, 'live');
    else if (family === undefined) families.set('', 'live');
  }
  let running = 0;
  let waiting = 0;
  let failed = 0;
  for (const state of families.values()) {
    if (state === 'error') failed += 1;
    else if (state === 'live') running += 1;
    else if (state === 'operator') waiting += 1;
  }
  return { total: families.size, running, waiting, failed };
}

/** The fleet in sessions, for the status bar's "14 sessions: 2 running". */
export function sessionCounts({ sessions, busyState, unreadSessions, agentStatus, awaitingSessions, generating, currentSessionKey }: FleetActivityInput): FleetCounts {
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

/**
 * The fleet in words for the top bar, in the board heading's urgency order (failing, waiting on
 * you, working); quiet when nothing is happening.
 */
export function fleetWords({ total, running, waiting, failed }: FleetCounts): string {
  const parts: string[] = [];
  if (failed > 0) parts.push(`${failed} failing`);
  if (waiting > 0) parts.push(`${waiting} waiting on you`);
  if (running > 0) parts.push(`${running} working`);
  if (parts.length > 0) return parts.join(', ');
  if (total === 0) return 'No agents';
  return `${total} ${total === 1 ? 'agent' : 'agents'}, all quiet`;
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
