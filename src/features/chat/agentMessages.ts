import type { ChatMessage, Session } from '@/types';
import { getSessionKey } from '@/types';
import {
  getAgentDisplayName, getSessionDisplayLabel, getSessionType, isTopLevelAgentSessionKey,
} from '@/features/sessions/sessionKeys';
import type { AgentMessage, ChatMsg } from './types';

const SEND_TOOL = 'sessions_send';

/** Text longer than this, or with more lines, starts folded to its summary. */
const FOLD_CHARS = 480;
const FOLD_LINES = 8;
const EXCERPT_CHARS = 280;

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * The sender of a message another agent put in this chat with `sessions_send`. The gateway hands
 * such a message over with the role `assistant`, so without this it reads as this chat's own agent.
 * Subagent reports and automation results come from other sources and keep their own look.
 */
export function receivedAgentMessage(message: ChatMessage): AgentMessage | undefined {
  const { provenance, senderSession } = message;
  if (provenance?.kind !== 'inter_session' || provenance.sourceTool !== SEND_TOOL) return undefined;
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
  const body = text(args.message);
  if (tool !== SEND_TOOL || !body) return undefined;
  return {
    direction: 'sent',
    sessionKey: text(args.sessionKey),
    agentId: text(args.agentId),
    sessionLabel: text(args.label),
    summary: text(args.description),
    text: body,
  };
}

/** What the call's result adds: where the message really went, whether it arrived, and an answer that came back with it. */
export function withSendResult(sent: AgentMessage, result: string, toolFailed: boolean): AgentMessage {
  let answer: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(result);
    if (parsed && typeof parsed === 'object') answer = parsed as Record<string, unknown>;
  } catch {
    // An error can come as plain text.
  }
  const failed = toolFailed || ['error', 'forbidden', 'not_delivered', 'unavailable'].includes(String(answer.status));
  const error = failed ? text(answer.error) ?? text(result) ?? 'The gateway gave no reason.' : undefined;
  return {
    ...sent,
    sessionKey: text(answer.sessionKey) ?? sent.sessionKey,
    reply: text(answer.reply),
    ...(error && { error, unconfirmed: /may have been accepted|timed out/i.test(error) }),
  };
}

export function agentMessageText(msg: ChatMsg): string {
  return msg.agentMessage?.text ?? msg.rawText;
}

export function isLongAgentMessage(msg: ChatMsg): boolean {
  const body = agentMessageText(msg);
  return body.length > FOLD_CHARS || body.split('\n').length > FOLD_LINES;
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
  const id = agentId ?? sessionKey?.match(/^agent:([^:]+):/)?.[1];
  const session = sessionKey ? find(sessionKey) : undefined;
  const listed = Boolean(session);
  const label = session ? getSessionDisplayLabel(session, mainAgentName) : undefined;
  if (!id) return { name: sessionLabel ?? label ?? 'Another agent', listed };

  const name = getAgentDisplayName(find(`agent:${id}:main`), id, mainAgentName);
  if (!sessionKey || isTopLevelAgentSessionKey(sessionKey)) return { name, agentId: id, listed };
  const type = getSessionType(sessionKey);
  const chat = sessionLabel ?? label ?? (type === 'subagent' ? 'subagent' : type === 'main' ? sessionKey.split(':').pop() : 'automation');
  return { name, agentId: id, chat, listed };
}
