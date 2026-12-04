/**
 * Opening context for calls that start with a reason: an answered agent call
 * and a call back about a missed one. The realtime model receives it as a
 * text note when the line opens and speaks first. It also words the note an
 * agent gets in its session when an answered call never connects.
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

/**
 * The operator answered, but the call screen closed without the voice line ever connecting. The
 * agent ended its turn expecting the call to carry its message, so it is asked to send it as one.
 * `error` is what the call screen showed; null when the operator ended the call first.
 */
export function buildFailedAnswerNote(error: string | null): string {
  return [
    '[Call update from Nerve, not typed by the operator]',
    'The operator picked up your call, but',
    error
      ? `the voice line failed: "${quoteReason(error)}".`
      : 'the call ended before the voice line connected.',
    'No call took place.',
    'Send the essentials of what you called about as a message instead, and do not call again right away.',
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
