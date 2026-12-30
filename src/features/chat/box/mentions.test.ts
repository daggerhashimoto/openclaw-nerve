import { describe, expect, it } from 'vitest';
import { applyMention, getMentionQuery, mentionTokens } from './mentions';
import { pillSegments } from './pills';

const agents = new Set(['ada', 'main']);
const pills = (text: string) => pillSegments(text, agents)
  .filter((segment) => segment.kind === 'pill')
  .map((segment) => segment.text);

describe('references in text that is parsed already', () => {
  const words = (text: string, parsed: boolean) => [...mentionTokens(text, { parsed })]
    .map(({ start, end }) => text.slice(start, end)).filter((word) => word.length > 1);

  it.each(['a ` then @ada', '~~~ @ada', '\\ @ada', '    @ada', '$$ and @ada'])('finds what no Markdown hides in %s', (text) => {
    expect(words(text, true)).toEqual(['@ada']);
  });

  it('keeps the rules of the message box for what is still Markdown', () => {
    expect(words('a ` then @ada`', false)).toEqual([]);
    expect(words('$$ and $review', false)).toEqual([]);
    expect(words('$$ and $review', true)).toEqual(['$review']);
  });

  it.each(['person@ada', 'https://example.test/(@ada)', '$5', '$PATH', '5$review'])('leaves %s alone', (text) => {
    expect(words(text, true)).toEqual([]);
  });
});

describe('composer references', () => {
  it.each([
    'person@ada', 'é@ada', 'https://example.test/@ada', '@@ada', '\\@ada',
    '`@ada`', '``some ` @ada``', '```ts\n@ada\n```', '~~~text\n@ada\n~~~',
    'next:\n\n    @ada', '\t@ada',
    'https://example.test/(@ada)', '(see https://example.test/(@ada))',
    'https://example.test/(@ada)?q=(@main)',
    '(https://example.test/(@ada))', '[docs](https://example.test/(@ada))',
  ])('leaves literal references alone in %s', (text) => {
    const caret = text.indexOf('@ada') + '@ada'.length;
    expect(getMentionQuery(text, caret)).toBeNull();
    expect(pills(text)).toEqual([]);
  });

  it.each(['(@ada)', 'ask (@ada)'])('still completes a parenthesized reference in %s', (text) => {
    expect(pills(text)).toEqual(['@ada']);
    expect(getMentionQuery(text, text.indexOf('@ada') + '@ada'.length)?.query).toBe('ada');
  });

  it('keeps a URL path literal while a later reference still completes', () => {
    const text = 'see https://example.test/(@ada) then @main';
    expect(pills(text)).toEqual(['@main']);
    expect(getMentionQuery(text, text.length)?.query).toBe('main');
    expect(pillSegments(text, agents).map((segment) => segment.text).join('')).toBe(text);
  });

  it('scans a long run of parenthesized references in one pass', () => {
    const repeated = '(@ada)'.repeat(4000);
    const started = performance.now();
    expect([...pillSegments(repeated, agents)].filter((segment) => segment.kind === 'pill')).toHaveLength(4000);
    expect(performance.now() - started).toBeLessThan(1000);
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

  it('reads a name in any script, and stops at punctuation', () => {
    expect(getMentionQuery('ask @李', 'ask @李'.length)?.query).toBe('李');
    expect(getMentionQuery('ask @José', 'ask @José'.length)?.query).toBe('José');
    expect(pills('ask @ada. ')).toEqual(['@ada']);
    expect(pills('mail me@ada.dev')).toEqual([]);
  });

  it('leaves a mention inside an indented code block to the code', () => {
    // The stray backtick decides nothing outside the block, so the line after it still reads
    expect(pills('    `\n\nask @ada')).toEqual(['@ada']);
  });

  it('keeps an indented line inside a list item as prose', () => {
    expect(pills('- item\n\n    ask @ada')).toEqual(['@ada']);
    expect(pills('- item\n\n        code @ada')).toEqual([]);
  });

  it('reads a name that carries a combining mark, and one written beyond the basic plane', () => {
    expect(getMentionQuery('ask @कि', 'ask @कि'.length)?.query).toBe('कि');
    expect(getMentionQuery('ask @𠮷', 'ask @𠮷'.length)?.query).toBe('𠮷');
    const query = getMentionQuery('ask @कि', 'ask @कि'.length)!;
    expect(applyMention('ask @कि, please', query, 'ada')).toEqual({
      text: 'ask @ada, please',
      caret: 'ask @ada'.length,
    });
  });

  it('treats a thematic break as no list item', () => {
    expect(pills('- - -\n\n    @ada')).toEqual([]);
  });

  it('ends a list item at an outdented paragraph', () => {
    expect(pills('- item\n\n prose\n\n    @ada')).toEqual([]);
    expect(pills('- item\n\n    ask @ada')).toEqual(['@ada']);
  });

  it('follows nested and indented list items to their own columns', () => {
    expect(pills('- a\n  - b\n\n      ask @ada')).toEqual(['@ada']);
    expect(pills('- a\n  - b\n\n        code @ada')).toEqual([]);
    expect(pills('- a\n  - b\n\n  back in a\n\n     ask @ada')).toEqual(['@ada']);
    expect(pills(' 1. a\n\n       ask @ada')).toEqual(['@ada']);
    expect(pills('text\n\n    - @ada')).toEqual([]);
  });

  it('ends the code of a list item where its text goes on', () => {
    expect(pills('- a\n\n      code @ada\n\n    ask @main')).toEqual(['@main']);
  });

  it('reads skills by the same rules for links, lists, code and scripts', () => {
    expect(pills('https://example.test/($weather) then $check-pr')).toEqual(['$check-pr']);
    expect(pills('- item\n\n    use $weather')).toEqual(['$weather']);
    expect(pills('- item\n\n        code $weather')).toEqual([]);
    expect(pills('    `\n\nuse $weather')).toEqual(['$weather']);
    expect(getMentionQuery('use $𠮷', 'use $𠮷'.length)).toMatchObject({ kind: '$', query: '𠮷' });
  });

  it.each(['pay $$ to @ada', 'worth $$$ says @ada'])('keeps an agent after dollars that open no formula in %s', (text) => {
    expect(pills(text)).toEqual(['@ada']);
    expect(getMentionQuery(text, text.length)?.query).toBe('ada');
  });

  it('offers no skill in a formula that is still being written', () => {
    expect(getMentionQuery('$$x $hid', '$$x $hid'.length)).toBeNull();
    expect(pills('$$x $hidden and `@ada`')).toEqual([]);
  });
});
