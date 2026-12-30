import { expect, it } from 'vitest';
import { commandEndOf, outcomeOf, refusalWords } from './callOutcome';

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

it('reads how a command ended only where OpenClaw writes it', () => {
  expect(commandEndOf('! [rejected]\n\n(Command exited with code 1)')).toEqual({ exitCode: 1 });
  expect(commandEndOf('(Command exited with code 137)\n\n(took 1m 3s)')).toEqual({ exitCode: 137 });
  expect(commandEndOf('A warning\n\nCommand still running (session a-b, pid 7), times out in 5m. Use process.')).toEqual({ stillRuns: true });
  for (const result of ['ok', '', undefined, '(Command exited with code 0)', '(Command exited with code 1)\nand then it went on', 'it says "Command still running (session x)"']) {
    expect(commandEndOf(result)).toEqual({});
  }
});
