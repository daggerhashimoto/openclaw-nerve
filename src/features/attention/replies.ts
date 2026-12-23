import type { InlineReplies, ReplyOrigin } from './useInlineReplies';

/** What the Desk hands its fields to send with. */
export interface ReplyConfig {
  store: InlineReplies;
  connected: boolean;
  /** The socket is on its way up (every page load starts here); not an outage. */
  connecting: boolean;
  /** The display name of the agent a chat belongs to, for items with no owner of their own. */
  nameOf?: (sessionKey: string) => string | undefined;
}

/** A send is possible: connected, somebody to send to, words, and nothing on its way to that chat. */
export function canSend(config: ReplyConfig, sessionKey: string | undefined, busy: boolean, draft: string): boolean {
  return Boolean(config.connected && sessionKey && !busy && draft.trim());
}

/** False when it cannot start; otherwise whether the gateway took it. */
export function startSend(config: ReplyConfig, sessionKey: string | undefined, busy: boolean, text: string, origin: ReplyOrigin): false | Promise<boolean> {
  if (!sessionKey || !canSend(config, sessionKey, busy, text)) return false;
  return config.store.send(sessionKey, text, origin);
}
