import type { rosterAttention } from '../rosterAttention';

export type Flag = ReturnType<typeof rosterAttention>[number];

/** A raised flag's key on the board. */
export const flagNavKey = (sessionKey: string) => `flag:${sessionKey}`;
