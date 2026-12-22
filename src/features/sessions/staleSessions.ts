import type { Session } from '@/types';

/**
 * Rows kept on screen over a dropped line. They may be shown and opened, but until the new connection
 * has listed the sessions nothing may be done to one: a run may have ended, a conversation may have been
 * replaced, and the connection may be another viewer's. Sending a message is not one of these things: it
 * names its chat, and the gateway checks the new connection's right to send.
 */

/** Why nothing can be done with a session yet. */
export const SESSIONS_STALE_MESSAGE = 'Nerve lost the connection and is reading the agents list again. Try again in a moment.';

/** A row without what the gateway said of this viewer's rights in the chat: only the next list says what they are now. */
export function withoutViewerFields(session: Session): Session {
  const kept = { ...session };
  delete kept.sharingRole;
  delete kept.invitedAccess;
  delete kept.sendDisabledReason;
  return kept;
}
