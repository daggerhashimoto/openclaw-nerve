import { getSessionKey, type Session } from '@/types';

const LABELS = {
  hand: 'Hand raised', key: 'Key needed', alert: 'Alert',
  flag: 'Flagged', lock: 'Locked', hourglass: 'Waiting',
};

/** A note alone is not a question. Only an explicit, current attention flag supersedes inference. */
export function rosterAttention(sessions: readonly Session[], now: number) {
  return sessions.flatMap(session => {
    const key = getSessionKey(session);
    const status = session.agentStatus;
    if (!key || !status?.attention || !Object.hasOwn(LABELS, status.attention) ||
        typeof status.note !== 'string' || !status.note.trim() ||
        (status.expiresAt !== undefined && (!Number.isFinite(status.expiresAt) || status.expiresAt <= now))) return [];
    return [{ key, label: LABELS[status.attention], note: status.note.trim().slice(0, 120) }];
  });
}
