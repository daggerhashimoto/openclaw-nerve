/**
 * Opening context for calls that start with a reason: an answered agent call
 * and a call back about a missed one. The realtime model receives it as a
 * text note when the line opens and speaks first.
 */

const MAX_REASON_CHARS = 500;

function quoteReason(reason: string): string {
  return reason.trim().slice(0, MAX_REASON_CHARS).replace(/\s+/g, ' ');
}

/** The operator answered a call the agent placed. */
export function buildIncomingCallOpening(reason: string): string {
  return [
    '[Call context from Nerve, not spoken by the operator]',
    'You called the operator and they just picked up.',
    `Why you called: "${quoteReason(reason)}"`,
    'Greet them in a few words, then get straight to the point.',
    'Keep it brief and conversational; consult the agent if you need details.',
  ].join(' ');
}

/** The operator is calling back about a call they missed. */
export function buildCallBackOpening(reason: string): string {
  return [
    '[Call context from Nerve, not spoken by the operator]',
    'The operator is calling you back about a call of yours they missed.',
    `You had called because: "${quoteReason(reason)}"`,
    'Thank them for calling back in a few words and pick that up briefly.',
    'If it is no longer relevant, say so and ask what they need.',
  ].join(' ');
}
