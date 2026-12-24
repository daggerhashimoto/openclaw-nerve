/**
 * What a result says about a call that did not simply run: somebody or a rule said no, or it only asked.
 * The words are OpenClaw's own ("Exec denied (gateway id=…, user-denied): …", "Approval required (id …)")
 * and those of Claude Code. Only the first line counts, so that a file about such things is no refusal.
 */

const REFUSED = [
  /^(?:error:\s*)?exec denied\b/i,
  /^(?:error:\s*)?permission to use \S+(?: with command .*)? has been denied\b/i,
  /^(?:error:\s*)?the user (?:doesn't|does not|didn't|did not) want to (?:proceed with|take) this (?:tool use|action)\b/i,
  /^(?:error:\s*)?(?:the )?(?:command|call|request|tool call) (?:was )?(?:denied|rejected|refused) by (?:the )?(?:operator|user)\b/i,
];
const ASKED = /^approval required \(id\b/i;

export function outcomeOf(result: string | undefined): 'refused' | 'asked' | undefined {
  const line = result?.trimStart().split('\n', 1)[0].slice(0, 400) ?? '';
  if (REFUSED.some((words) => words.test(line))) return 'refused';
  return ASKED.test(line) ? 'asked' : undefined;
}

/** Why it did not run, in a few words for its line. Who said no is not in the result. */
export function refusalWords(result: string): string {
  const line = result.trimStart().split('\n', 1)[0];
  if (/approval-timeout|timed out/i.test(line)) return 'the time for an OK ran out';
  return /user-denied|by (?:the )?(?:operator|user)|user (?:doesn't|does not|didn't|did not) want/i.test(line) ? 'the answer was no' : 'not allowed';
}
