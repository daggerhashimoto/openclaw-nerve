import { durationInWords } from '@/lib/timeWords';

/** "timeout after 10000ms", "timed out after 10 seconds": how long somebody waited, in ms. */
function waited(message: string): number | null {
  const match = /(?:time(?:d\s*)?-?\s*out|took longer than)\D{0,20}(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?\b/i.exec(message);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (unit?.startsWith('s')) return amount * 1000;
  // Without a unit, a large number can only be milliseconds
  return unit || amount >= 1000 ? amount : amount * 1000;
}

function sentence(text: string): string {
  const clean = text.replace(/^\s*(?:Uncaught\s+)?(?:\w*Error:\s*)+/i, '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const capital = clean.charAt(0).toUpperCase() + clean.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

/**
 * Why something did not load, as one sentence under the headline: "The gateway took longer than 10
 * seconds to answer." It says what is known and nothing more. A reason somebody wrote for people
 * stands as it is.
 */
export function loadReason(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').trim();
  const after = waited(message);
  if (after !== null) return `The gateway took longer than ${durationInWords(after)} to answer.`;
  if (name === 'TimeoutError' || name === 'AbortError' || /\btime(?:d\s*)?-?\s*out\b/i.test(message)) return 'The gateway took too long to answer.';
  // The browsers' own words for a request that never got through
  if (/(?:^|:\s*)(?:failed to fetch|load failed|fetch failed|network ?error\b.*)\.?$/i.test(message)) return 'Nerve did not answer.';
  if (/not connected|websocket disconnected|^disconnected$/i.test(message)) return 'Nerve was not connected to the gateway.';
  const status = /^(?:HTTP|status)?\s*:?\s*([45]\d\d)\b/i.exec(message);
  if (status) return `Nerve answered with an error, ${status[1]}.`;
  // "Failed to fetch crons" and its like only repeat the headline
  if (/^failed to (?:fetch|load|read)\b[^:]*$/i.test(message)) return 'The gateway answered with an error and gave no reason.';
  return sentence(message) || 'The gateway answered with an error and gave no reason.';
}
