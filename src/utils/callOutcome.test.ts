import { expect, it } from 'vitest';
import { outcomeOf, refusalWords } from './callOutcome';

it.each([
  ['Exec denied (gateway id=ap-1, user-denied): git push --force\nThe operator said no.', 'refused'],
  ['exec denied: allowlist miss', 'refused'],
  ["The user doesn't want to proceed with this tool use. The tool use was rejected.", 'refused'],
  ['Permission to use Bash with command rm -rf / has been denied.', 'refused'],
  ['The command was denied by the operator.', 'refused'],
  ['Approval required (id 1a2b, full 1a2b3c4d).\nHost: gateway', 'asked'],
  ['remote: Permission to app.git denied to ada.', undefined],
  ['The docs say: exec denied (user-denied) means that somebody said no.', undefined],
  ['', undefined],
  [undefined, undefined],
])('reads %j as %s', (result, outcome) => {
  expect(outcomeOf(result)).toBe(outcome);
});

it.each([
  ['Exec denied (gateway id=ap-1, user-denied): git push', 'the answer was no'],
  ["The user doesn't want to proceed with this tool use.", 'the answer was no'],
  ['Exec denied (gateway id=ap-1, approval-timeout: allowlist-miss): git push', 'the time for an OK ran out'],
  ['exec denied: allowlist miss', 'not allowed'],
])('says of %j that %s', (result, words) => {
  expect(refusalWords(result)).toBe(words);
});
