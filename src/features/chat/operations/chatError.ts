/** The gateway's own words for a turn that ended in error, when it sent any. */
export function chatErrorText(payload: { errorMessage?: unknown; error?: unknown }): string {
  const raw = typeof payload.errorMessage === 'string' && payload.errorMessage.trim()
    ? payload.errorMessage
    : typeof payload.error === 'string' ? payload.error : '';
  const text = raw.trim();
  return text ? (/^error\b/iu.test(text) ? text : `Error: ${text}`) : '';
}
