import type { ToolCall } from '@/utils/finishedWork';

/** Work that was handed to another agent, in a chat of its own. */
export interface Handed {
  sessionKey: string;
  title?: string;
  agentId?: string;
}

/** The chat a call started, by the key in its result. Null when the result names none. */
export function handedBy(call: ToolCall | null, result: string | undefined): Handed | null {
  if (!call || !/^(?:mcp__\w+?__)?(?:sessions_spawn|task|agent)$/i.test(call.name) || !result) return null;
  let answer: unknown;
  try {
    answer = JSON.parse(result);
  } catch {
    return null;
  }
  const { childSessionKey, sessionKey } = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
  const key = [childSessionKey, sessionKey].find((value): value is string => typeof value === 'string' && value !== '');
  if (!key) return null;
  const { label, description, agentId } = call.input ?? {};
  const title = [label, description].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return { sessionKey: key, title: title?.trim(), agentId: typeof agentId === 'string' ? agentId : /^agent:([^:]+):/.exec(key)?.[1] };
}
