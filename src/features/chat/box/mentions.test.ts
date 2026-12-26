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
    'https://example.test/(@ada)', '(see https://example.test/(@ada))',
    'https://example.test/(@ada)?q=(@main)',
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
});