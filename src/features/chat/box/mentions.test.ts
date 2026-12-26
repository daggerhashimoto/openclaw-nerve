import { describe, expect, it } from 'vitest';
import { applyMention, getMentionQuery } from './mentions';
import { pillSegments } from './pills';

const agents = new Set(['ada', 'main']);
const pills = (text: string) => pillSegments(text, agents)
  .filter((segment) => segment.kind === 'pill')
  .map((segment) => segment.text);

describe('composer references', () => {
  it.each([
    'person@ada', 'é@ada', 'https://example.test/@ada', '@@ada', '\\@ada',
    '`@ada`', '``some ` @ada``', '```ts\n@ada\n```', '~~~text\n@ada\n~~~',
    'next:\n\n    @ada', '\t@ada',
  ])('leaves literal references alone in %s', (text) => {
    const caret = text.indexOf('@ada') + '@ada'.length;
    expect(getMentionQuery(text, caret)).toBeNull();
    expect(pills(text)).toEqual([]);
  });

  it('recognizes references again after a code span or fence closes', () => {
    for (const text of ['`@ada` then @main', '```ts\n@ada\n```\n@main', '~~~text\n@ada\n~~~\n@main']) {
      expect(pills(text)).toEqual(['@main']);
      expect(getMentionQuery(text, text.length)?.query).toBe('main');
      expect(pillSegments(text, agents).map((segment) => segment.text).join('')).toBe(text);
    }
  });

  it.each([
    ['ask @ad, please', 'ask @ada, please', 'ask @ada'.length],
    ['ask @ad next', 'ask @ada next', 'ask @ada '.length],
    ['ask @ad\nnext', 'ask @ada\nnext', 'ask @ada\n'.length],
    ['ask @ad', 'ask @ada ', 'ask @ada '.length],
  ])('completes %s without changing its separators', (text, expected, caret) => {
    const query = getMentionQuery(text, 'ask @ad'.length)!;
    expect(applyMention(text, query, 'ada')).toEqual({ text: expected, caret });
  });

  it.each([
    '$12', '$12.30', '$HOME', '$x + y$', '$alpha$', '$$x $hidden$$', '\\$escaped', 'tag$word',
    'https://example.test/$skill', '`$skill`', '~~~\n$skill\n~~~', 'next:\n\n    $skill',
  ])('does not decorate or complete literal dollars in %s', text => {
    expect(pills(text)).toEqual([]);
    expect(getMentionQuery(text, text.indexOf('$') + 1)).toBeNull();
  });

  it('keeps distinct skill references beside a price, math, prose and mention', () => {
    const text = '/status $check-pr: $weather, $12 $x+y$ @ada ($other_tool).';
    expect(pills(text)).toEqual(['/status', '$check-pr', '$weather', '@ada', '$other_tool']);
    expect(pillSegments(text, agents).map(segment => segment.text).join('')).toBe(text);
  });

  it('replaces the entire skill under the caret without removing punctuation', () => {
    const text = 'try $old-skill: now';
    const query = getMentionQuery(text, 'try $ol'.length)!;
    expect(applyMention(text, query, 'new-tool')).toEqual({ text: 'try $new-tool: now', caret: 'try $new-tool'.length });
  });

  it('does not style an unknown command or a command inside arguments', () => {
    expect(pills('/status.detail @ada')).toEqual(['@ada']);
    expect(pills('show /status for @ada')).toEqual(['@ada']);
    expect(pills('/status for @ada')).toEqual(['/status', '@ada']);
  });
});
