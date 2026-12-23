import type { Session } from '@/types';
import { getSessionKey } from '@/types';

const ROOT_AGENT_RE = /^agent:([^:]+):main$/;
const SUBAGENT_RE = /^((?:agent:[^:]+)):subagent:.+$/;
const CRON_RE = /^((?:agent:[^:]+)):cron:[^:]+$/;
const CRON_RUN_RE = /^(.+:cron:[^:]+):run:.+$/;
const CHAT_CHANNEL_RE = /^((?:agent:[^:]+))(?::[^:]+)*:(?:direct|channel|group):.+$/;

export type SessionType = 'main' | 'subagent' | 'cron' | 'cron-run';

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/**
 * The agent id OpenClaw gives an agent created under this name, so the preview key and the
 * workspace folder agree with the id the gateway answers with: an id that is already valid is
 * lower-cased, any other run of characters becomes a `-`, `_` stays, and nothing left is `agent`.
 */
function agentIdFromName(name: string): string {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (AGENT_ID_RE.test(trimmed)) return lower;
  const id = lower
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  return id || 'agent';
}

export function getSessionType(sessionKey: string): SessionType {
  if (CRON_RUN_RE.test(sessionKey)) return 'cron-run';
  if (CRON_RE.test(sessionKey)) return 'cron';
  if (SUBAGENT_RE.test(sessionKey)) return 'subagent';
  return 'main';
}

export function isTopLevelAgentSessionKey(sessionKey: string): boolean {
  return ROOT_AGENT_RE.test(sessionKey);
}

export function isSubagentSessionKey(sessionKey: string): boolean {
  return SUBAGENT_RE.test(sessionKey);
}

export function isCronSessionKey(sessionKey: string): boolean {
  return CRON_RE.test(sessionKey);
}

export function isCronRunSessionKey(sessionKey: string): boolean {
  return CRON_RUN_RE.test(sessionKey);
}

/**
 * Whether a frame reported under `frameKey` shows in the room `roomKey`. An
 * isolated cron run reports under its own key, `<cron room>:run:<session>`, and
 * shows in its cron's room as well as in a room opened on that key itself.
 */
export function isFrameOfRoom(frameKey: string | undefined, roomKey: string): frameKey is string {
  if (!frameKey) return false;
  if (frameKey === roomKey) return true;
  return frameKey.match(CRON_RUN_RE)?.[1] === roomKey;
}

export function getRootAgentId(sessionKey: string): string | null {
  const rootMatch = sessionKey.match(ROOT_AGENT_RE);
  if (rootMatch) return rootMatch[1];

  const subagentMatch = sessionKey.match(SUBAGENT_RE);
  if (subagentMatch) return subagentMatch[1].split(':')[1] ?? null;

  const cronMatch = sessionKey.match(CRON_RE);
  if (cronMatch) return cronMatch[1].split(':')[1] ?? null;

  const cronRunMatch = sessionKey.match(/^((?:agent:[^:]+)):cron:[^:]+:run:.+$/);
  if (cronRunMatch) return cronRunMatch[1].split(':')[1] ?? null;

  const chatChannelMatch = sessionKey.match(CHAT_CHANNEL_RE);
  if (chatChannelMatch) return chatChannelMatch[1].split(':')[1] ?? null;

  return null;
}

/**
 * The agent any agent-scoped key belongs to (`agent:<id>:...`), including session kinds
 * getRootAgentId does not know. Removing an agent uses it to find everything that was its.
 */
export function getSessionAgentId(sessionKey: string): string | null {
  return sessionKey.match(/^agent:([^:]+):/)?.[1] ?? null;
}

export function getRootAgentSessionKey(sessionKey: string): string | null {
  const rootId = getRootAgentId(sessionKey);
  return rootId ? `agent:${rootId}:main` : null;
}

export function inferParentSessionKey(sessionKey: string): string | null {
  const cronRunMatch = sessionKey.match(CRON_RUN_RE);
  if (cronRunMatch) return cronRunMatch[1];

  const subagentMatch = sessionKey.match(SUBAGENT_RE);
  if (subagentMatch) return `${subagentMatch[1]}:main`;

  const cronMatch = sessionKey.match(CRON_RE);
  if (cronMatch) return `${cronMatch[1]}:main`;

  const chatChannelMatch = sessionKey.match(CHAT_CHANNEL_RE);
  if (chatChannelMatch) return `${chatChannelMatch[1]}:main`;

  return null;
}

export function getExplicitParentCandidates(session: Session | undefined): string[] {
  const candidates: string[] = [];

  const parentSessionKey = typeof session?.parentSessionKey === 'string'
    ? session.parentSessionKey.trim()
    : '';
  if (parentSessionKey) candidates.push(parentSessionKey);

  const parentId = typeof session?.parentId === 'string'
    ? session.parentId.trim()
    : '';
  if (parentId && parentId !== parentSessionKey) candidates.push(parentId);

  return candidates;
}

export function resolveParentSessionKey(session: Session, knownKeys?: Set<string>): string | null {
  const sessionKey = getSessionKey(session);
  if (!sessionKey) return null;

  for (const explicitParent of getExplicitParentCandidates(session)) {
    if (!knownKeys || knownKeys.has(explicitParent)) return explicitParent;
  }

  const inferred = inferParentSessionKey(sessionKey);
  if (!inferred) return null;
  if (!knownKeys || knownKeys.has(inferred)) return inferred;
  return null;
}

export function isSessionDescendantOf(sessionKey: string, ancestorKey: string): boolean {
  let current = inferParentSessionKey(sessionKey);
  while (current) {
    if (current === ancestorKey) return true;
    current = inferParentSessionKey(current);
  }
  return false;
}

export function isRootChildSession(sessionKey: string, rootSessionKey: string): boolean {
  return getRootAgentSessionKey(sessionKey) === rootSessionKey && sessionKey !== rootSessionKey;
}

export function getTopLevelAgentSessions(sessions: Session[]): Session[] {
  return sessions
    .filter((session) => isTopLevelAgentSessionKey(getSessionKey(session)))
    .sort((a, b) => {
      const keyA = getSessionKey(a);
      const keyB = getSessionKey(b);
      if (keyA === 'agent:main:main') return -1;
      if (keyB === 'agent:main:main') return 1;

      const labelA = (a.displayName || a.label || keyA).toLowerCase();
      const labelB = (b.displayName || b.label || keyB).toLowerCase();
      return labelA.localeCompare(labelB);
    });
}

/**
 * Wording the starter IDENTITY.md leaves in place of a real name. A placeholder is not an
 * identity: reading one as a name would label an agent `_ (pick something you like) _`.
 */
const PLACEHOLDER_IDENTITY_NAMES = new Set([
  'pick something you like',
  'your name',
  'not set yet',
  'agent',
  'name',
]);

/** Strips the markdown emphasis and trailing punctuation a template wraps a value in. */
function cleanIdentityValue(value: string): string {
  let cleaned = value.replace(/\*\*|__/g, '').trim();
  // Strip emphasis and sentence punctuation together, repeatedly: `_(name)_.`
  // leaves the closing underscore on the first pass if punctuation runs last.
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cleaned
      .replace(/^[*_`~]+|[*_`~]+$/g, '')
      .trim()
      .replace(/[.!?…]+$/g, '')
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

/**
 * True for empty values and the starter IDENTITY.md's stand-in text. The gateway and the
 * workspace are both untrusted here: no such text may ever reach a label or a card.
 */
export function isPlaceholderIdentityName(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return true;
  const cleaned = cleanIdentityValue(value)
    .replace(/^\((.*)\)$/s, '$1')
    .trim()
    .toLowerCase();
  return cleaned === '' || PLACEHOLDER_IDENTITY_NAMES.has(cleaned);
}

/**
 * The agent name from an IDENTITY.md. Only a value on the same line as the `Name` field counts:
 * the starter file leaves `Name:` empty with `_(pick something you like)_` on the next line, and
 * a pattern allowed to cross that newline would report the template text as the agent's name.
 */
export function extractIdentityName(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\*\*|__/g, '');
    const match = line.match(/^\s*(?:[-*]\s*)?Name\s*:\s*(.*)$/i);
    if (!match) continue;
    const name = cleanIdentityValue(match[1]);
    if (!name || isPlaceholderIdentityName(name)) continue;
    return name;
  }
  return null;
}

/** `Sam (@sam) id:42` or a phone number: whom a chat on a messaging app is with, as the gateway writes it. */
const CONTACT_LABEL = /\sid:\S+$|^\+?\d[\d\s().-]{5,}$/i;

/**
 * The name the operator gave an agent: Rename in the list of agents writes it as the label of the
 * agent's main chat. A label the gateway makes by itself is none: `main`, `heartbeat`, `Kim (main)`,
 * or the contact, where the main chat is also the one with somebody on a messaging app.
 */
export function getGivenAgentName(rootSession: Session | undefined): string | undefined {
  const given = rootSession?.label?.trim();
  if (!given || isPlaceholderIdentityName(given) || ['main', 'heartbeat'].includes(given.toLowerCase())) return undefined;
  const origin = (rootSession as { origin?: { label?: unknown } } | undefined)?.origin;
  if (CONTACT_LABEL.test(given) || given === origin?.label) return undefined;
  const agentId = rootSession ? getRootAgentId(getSessionKey(rootSession)) : null;
  return agentId && given.toLowerCase().endsWith(` (${agentId.toLowerCase()})`) ? undefined : given;
}

/**
 * The one name of an agent, everywhere it is named and for the letters on its key: the name it was
 * given ({@link getGivenAgentName}), else its identity name (`Kim`). Falls back to the configured
 * agent name for `main` and to a name made from the id otherwise.
 */
export function getAgentDisplayName(rootSession: Session | undefined, agentId: string, agentName = 'Agent'): string {
  const given = getGivenAgentName(rootSession);
  if (given) return given;
  const identityName = rootSession?.identityName;
  if (identityName && !isPlaceholderIdentityName(identityName)) return identityName.trim();
  if (agentId === 'main') return agentName || 'Agent';
  return agentId ? agentId.charAt(0).toUpperCase() + agentId.slice(1) : 'Agent';
}

export function getSessionDisplayLabel(session: Session, agentName = 'Agent'): string {
  const sessionKey = getSessionKey(session);
  const rootId = getRootAgentId(sessionKey);
  const identityName = session.identityName && !isPlaceholderIdentityName(session.identityName)
    ? session.identityName.trim()
    : undefined;
  const explicitLabel = session.label?.trim();
  const safeLabel = explicitLabel && !isPlaceholderIdentityName(explicitLabel) ? explicitLabel : undefined;
  const displayName = session.displayName?.trim();
  const safeDisplayName = displayName && !isPlaceholderIdentityName(displayName) ? displayName : undefined;

  if (sessionKey === 'agent:main:main') {
    const normalized = safeLabel?.toLowerCase();
    if (safeLabel && normalized !== 'main' && normalized !== 'heartbeat') return safeLabel;
    return `${identityName ?? agentName} (main)`;
  }

  if (isTopLevelAgentSessionKey(sessionKey)) {
    if (safeLabel) return safeLabel;
    if (identityName && rootId) return `${identityName} (${rootId})`;
    if (rootId) return rootId;
  }

  if (safeLabel) return safeLabel;
  if (safeDisplayName) return safeDisplayName;

  if (isCronSessionKey(sessionKey)) {
    return `Cron ${sessionKey.split(':')[3]?.slice(0, 8) || ''}`.trim();
  }

  if (isCronRunSessionKey(sessionKey)) {
    return `Run ${sessionKey.split(':').pop()?.slice(0, 8) || ''}`.trim();
  }

  if (isSubagentSessionKey(sessionKey)) {
    return `Subagent ${sessionKey.split(':').pop()?.slice(0, 8) || ''}`.trim();
  }

  return sessionKey.split(':').pop() || sessionKey;
}

/** Any gateway key scoped to an agent (`agent:<id>:...`) belongs to that agent's family. */
const AGENT_SCOPED_RE = /^agent:([^:]+):.+$/;

function getKeyAgentId(sessionKey: string): string | null {
  return getRootAgentId(sessionKey) ?? sessionKey.match(AGENT_SCOPED_RE)?.[1] ?? null;
}

/**
 * The agent family a session belongs to. An agent-scoped key names it outright. A nonstandard key
 * follows its explicit parent (`parentSessionKey`, then `parentId`) the way the sidebar tree places
 * the row: the first candidate that names an agent or is a loaded session, up to a session whose
 * key names its agent. A parent cycle names no family.
 */
function resolveAgentFamilyId(sessionKey: string, sessions: Session[]): string | null {
  const byKey = new Map(sessions.map((candidate) => [getSessionKey(candidate), candidate]));
  const visited = new Set<string>();
  let key: string | undefined = sessionKey;

  while (key && !visited.has(key)) {
    const agentId = getKeyAgentId(key);
    if (agentId) return agentId;
    visited.add(key);
    const session = byKey.get(key);
    key = session
      ? getExplicitParentCandidates(session).find((parent) => getKeyAgentId(parent) !== null || byKey.has(parent))
      : undefined;
  }

  return null;
}

export interface ChatRoomNames {
  /** The agent family the open session belongs to, if any; its hue colours the room. */
  agentId: string | null;
  /** Who speaks for the agent: the name on its replies and the header nameplate. */
  agentName: string;
  /** The session's own name, set only when it names someone or something other than the agent. */
  sessionName?: string;
}

/**
 * The names an open chat room shows: who the agent's replies belong to, and what the session is
 * called when that is not the agent.
 *
 * A root agent session (`agent:<id>:main`) and a subagent session are named after the agent that
 * runs them, so their own label is the speaker and there is no separate session name. Every other
 * session under an agent (a direct or channel conversation from Telegram, Discord and the like, a
 * group, topic or thread, a cron job or one of its runs) is a conversation that agent holds: its
 * label names the peer, the room or the job, never the agent. Its replies belong to the agent
 * family, named as the family's root row names it, and its label becomes the session name. A
 * session whose key names no agent belongs to the family its explicit parent chain leads to.
 *
 * A chat the list has no row for still belongs to the agent in its key: it goes by that agent's name in
 * `knownNames`, else by its id. Only the main agent's own chat takes `mainAgentName`.
 */
export function getChatRoomNames(
  sessionKey: string, sessions: Session[], mainAgentName = 'Agent', knownNames: Readonly<Record<string, string>> = {},
): ChatRoomNames {
  const session = sessions.find((candidate) => getSessionKey(candidate) === sessionKey);
  const ownLabel = session ? getSessionDisplayLabel(session, mainAgentName) : undefined;
  const agentId = resolveAgentFamilyId(sessionKey, sessions);

  if (!agentId || isTopLevelAgentSessionKey(sessionKey) || isSubagentSessionKey(sessionKey)) {
    if (ownLabel || !agentId || sessionKey === 'agent:main:main') return { agentId, agentName: ownLabel ?? mainAgentName };
    return { agentId, agentName: getSessionDisplayLabel({ sessionKey, identityName: knownNames[agentId] }, mainAgentName) };
  }

  const rootKey = `agent:${agentId}:main`;
  const root = sessions.find((candidate) => getSessionKey(candidate) === rootKey)
    ?? { sessionKey: rootKey, identityName: knownNames[agentId] };
  const names: ChatRoomNames = { agentId, agentName: getSessionDisplayLabel(root, mainAgentName) };
  if (ownLabel) names.sessionName = ownLabel;
  return names;
}

export function pickDefaultSessionKey(sessions: Session[], preferredKey?: string): string {
  if (preferredKey && sessions.some((session) => getSessionKey(session) === preferredKey)) {
    return preferredKey;
  }

  const topLevelAgents = getTopLevelAgentSessions(sessions);
  if (topLevelAgents.length > 0) {
    return getSessionKey(topLevelAgents[0]);
  }

  if (sessions.length > 0) {
    return getSessionKey(sessions[0]);
  }

  return '';
}

export function buildAgentRootSessionKey(
  name: string,
  existingKeys: Iterable<string>,
): string {
  const baseId = agentIdFromName(name);
  const existing = new Set(existingKeys);

  let candidate = `agent:${baseId}:main`;
  if (!existing.has(candidate)) return candidate;

  let suffix = 2;
  while (existing.has(candidate)) {
    candidate = `agent:${baseId}-${suffix}:main`;
    suffix += 1;
  }

  return candidate;
}

export function getAgentRegistrationName(name: string, sessionKey: string): string {
  const agentId = getRootAgentId(sessionKey);
  const baseId = agentIdFromName(name);

  if (!agentId || agentId === baseId) return name;

  const suffix = agentId.startsWith(`${baseId}-`) ? agentId.slice(baseId.length + 1) : '';
  if (/^\d+$/.test(suffix)) return `${name} ${suffix}`;

  return agentId;
}
