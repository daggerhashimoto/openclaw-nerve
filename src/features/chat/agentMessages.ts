import type { ChatMessage, Session } from '@/types';
import { getSessionKey } from '@/types';
import {
  getAgentDisplayName, getSessionDisplayLabel, getSessionType, isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import type { AgentMessage, ChatMsg } from './types';

export const AGENT_SEND_TOOL = 'sessions_send';

/** Text longer than this, or with more lines, starts folded to its summary. */
const FOLD_CHARS = 480;
const FOLD_LINES = 8;
const EXCERPT_CHARS = 280;

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const record = (value: unknown) => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/**
 * The sender of a message another agent put in this chat with `sessions_send`. The gateway hands
 * such a message over with the role `assistant`, so without this it reads as this chat's own agent.
 * Subagent reports and automation results come from other sources and keep their own look.
 */
export function receivedAgentMessage(message: ChatMessage): AgentMessage | undefined {
  const { provenance, senderSession } = message;
  if (provenance?.kind !== 'inter_session' || provenance.sourceTool !== AGENT_SEND_TOOL) return undefined;
  return {
    direction: 'received',
    sessionKey: text(senderSession?.sessionKey) ?? text(provenance.sourceSessionKey),
    agentId: text(senderSession?.agentId),
    sessionLabel: text(senderSession?.label),
    summary: text(provenance.sourceSummary),
  };
}

/** The message a `sessions_send` call put in another agent's chat. */
export function sentAgentMessage(tool: string, args: Record<string, unknown>): AgentMessage | undefined {
  const words = text(args.message);
  if (tool !== AGENT_SEND_TOOL || !words) return undefined;
  return {
    direction: 'sent',
    sessionKey: text(args.sessionKey),
    agentId: text(args.agentId),
    sessionLabel: text(args.label),
    summary: text(args.description),
    text: words,
  };
}

function readResult(result: string): Record<string, unknown> {
  try {
    return record(JSON.parse(result));
  } catch {
    return {}; // An error can come as plain text.
  }
}

/** The tool names its run in every result of its own. One that names none is a call cut off on the way. */
function arrived({ status, runId, error, sentBeforeError, selfHold }: Record<string, unknown>): 'yes' | 'no' | 'unknown' {
  if (sentBeforeError === true || status === 'timeout') return 'yes';
  const unsure = !runId || record(selfHold).acceptance === 'uncertain' || String(error).includes('may have been accepted');
  return unsure ? 'unknown' : 'no';
}

/** What the call's result adds: where the message went, whether it arrived, and an answer that came back with it. */
export function withSendResult(sent: AgentMessage, result: string, toolFailed: boolean): AgentMessage {
  const answer = readResult(result);
  const failed = typeof answer.status === 'string' ? ['error', 'forbidden', 'timeout'].includes(answer.status) : toolFailed;
  return {
    ...sent,
    sessionKey: text(answer.sessionKey) ?? sent.sessionKey,
    reply: text(answer.reply),
    problem: failed ? { reason: text(answer.error) ?? text(result) ?? 'No reason given.', arrived: arrived(answer) } : undefined,
  };
}

export function agentMessageText(msg: ChatMsg): string {
  return msg.agentMessage?.text ?? msg.rawText;
}

export function isLongAgentMessage(msg: ChatMsg): boolean {
  const words = agentMessageText(msg);
  return words.length > FOLD_CHARS || words.split('\n').length > FOLD_LINES;
}

/** The sender's own summary, or else the start of the message without its markdown. */
export function agentMessageGist(msg: ChatMsg): string {
  if (msg.agentMessage?.summary) return msg.agentMessage.summary;
  const plain = agentMessageText(msg).slice(0, EXCERPT_CHARS * 3)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|[`~]/g, '')
    .replace(/\s+/g, ' ').trim();
  return plain.length > EXCERPT_CHARS ? plain.slice(0, EXCERPT_CHARS).trimEnd() + '…' : plain;
}

/** One end of an agent message, as the chat names it. */
export interface AgentParty {
  name: string;
  /** The agent whose hue the name takes; none when the key names no agent. */
  agentId?: string;
  /** The chat it happened in, when that is not the agent's main chat. */
  chat?: string;
  /** The chat is in the session list, so it can be opened. */
  listed: boolean;
}

/** Names from the live session list; an agent or chat that is gone is named by its id. */
export function describeAgentParty(
  { sessionKey, agentId, sessionLabel }: Pick<AgentMessage, 'sessionKey' | 'agentId' | 'sessionLabel'>,
  sessions: readonly Session[],
  mainAgentName: string,
): AgentParty {
  const find = (key: string) => sessions.find(session => getSessionKey(session) === key);
  const session = sessionKey ? find(sessionKey) : undefined;
  const listed = Boolean(session);
  const label = session && getSessionDisplayLabel(session, mainAgentName);
  const id = sessionKey?.match(/^agent:([^:]+):/)?.[1] ?? agentId?.toLowerCase();
  if (!id) return { name: label ?? sessionLabel ?? sessionKey ?? 'Another agent', listed };

  const name = getAgentDisplayName(find(`agent:${id}:main`), id, mainAgentName);
  if (!sessionKey) return { name, agentId: id, chat: sessionLabel, listed };
  if (isTopLevelAgentSessionKey(sessionKey)) return { name, agentId: id, listed };
  switch (getSessionType(sessionKey)) {
    // The gateway names an automation by its job. The list may only know the run's id.
    case 'cron':
    case 'cron-run': return { name, agentId: id, chat: sessionLabel ?? label ?? 'automation', listed };
    case 'subagent': return { name, agentId: id, chat: label ?? sessionLabel ?? 'subagent', listed };
    default: return { name, agentId: id, chat: label ?? sessionLabel ?? sessionKey.split(':').pop(), listed };
  }
}
