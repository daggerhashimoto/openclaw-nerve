import { describe, expect, it } from 'vitest';
import { leadSentence } from './itemPresentation';

describe('leadSentence', () => {
  it('is the first sentence of plain text', () => {
    expect(leadSentence('Patched the retry backoff and reran\nthe suite. All 41 tests pass.')).toBe('Patched the retry backoff and reran the suite.');
    expect(leadSentence('Fixed #12.')).toBe('Fixed #12.');
  });

  it('takes the next sentence along when the first says no more than that it is done', () => {
    expect(leadSentence('**Done.** The import runs in 4 s. More below.')).toBe('Done. The import runs in 4 s.');
    expect(leadSentence('Done.\n\nThe import runs in 4 s.')).toBe('Done. The import runs in 4 s.');
    expect(leadSentence('Done.')).toBe('Done.');
  });

  it('gives a heading way to what stands under it, and shows the heading when nothing does', () => {
    expect(leadSentence('## Ready for review\n\nThe retry waits twice as long each time. See below.')).toBe('The retry waits twice as long each time.');
    expect(leadSentence('**Report**\nThe retry waits longer.')).toBe('The retry waits longer.');
    expect(leadSentence('# Ready for review\n')).toBe('Ready for review');
  });

  it('takes the marks off', () => {
    expect(leadSentence('**Done:** opened [PR #460](https://github.com/acme/app/pull/460) for `retry.ts`, with *no* new packages.'))
      .toBe('Done: opened PR #460 for retry.ts, with no new packages.');
    expect(leadSentence('> - [x] ~~Two~~ three files, snake_case_name and 2 * 3 * 4')).toBe('Two three files, snake_case_name and 2 * 3 * 4');
  });

  it('takes the first point of a list, along with a line that announces it', () => {
    expect(leadSentence('- Rebased on master\n- Tests pass')).toBe('Rebased on master');
    expect(leadSentence('What changed:\n\n1. The retry waits longer\n2. A test for it')).toBe('What changed: The retry waits longer');
  });

  it('skips code, tables and rules', () => {
    expect(leadSentence('```sh\nnpm test\n```\n\n---\n| a | b |\n|---|---|\nAll green.')).toBe('All green.');
    // Nothing but code: the text as it is, rather than an empty line.
    expect(leadSentence('```\nnpm test\n```')).toContain('npm test');
  });
});
