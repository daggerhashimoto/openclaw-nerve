/** Code fences with the real highlight.js: only registered languages get colour, nothing is guessed. */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('./CodeBlockActions', () => ({
  CodeBlockActions: () => null,
}));

import { MarkdownRenderer } from './MarkdownRenderer';

function fence(language: string, body: string): HTMLElement {
  const { container } = render(<MarkdownRenderer content={'```' + language + '\n' + body + '\n```'} />);
  const code = container.querySelector('pre.hljs code');
  if (!code) throw new Error('no code block rendered');
  return code as HTMLElement;
}

const OUTPUT = ['$ npm test', 'PASS 12 tests in 3.4s', 'error: "foo" not found at line 7'].join('\n');

describe('MarkdownRenderer diffs', () => {
  const show = (body: string, props: { arriving?: boolean } = {}) => render(<MarkdownRenderer content={'```diff\n' + body + '\n```'} {...props} />).container;

  it('draws a diff as the changes of its file, with path and counts in the head', () => {
    const page = show('--- a/src/a.ts\n+++ b/src/a.ts\n same\n-old &lt; one\n+new\n+more');
    expect(page.querySelector('.well-head')).toHaveTextContent('src/a.ts+2-1');
    expect([...page.querySelectorAll('.well-line')].map((line) => line.textContent)).toEqual([' same', '-old &lt; one', '+new', '+more']);
    expect(page.querySelector('pre pre')).toBeNull();
  });

  it('gives every file a block of its own', () => {
    expect(show('--- a/a\n+++ b/a\n+1\n--- a/b\n+++ b/b\n-2').querySelectorAll('.well')).toHaveLength(2);
  });

  it('keeps the mark at the end while it arrives, and stays a code block without a changed line', () => {
    expect([...show('-old\n+ne', { arriving: true }).querySelectorAll('.arriving')].map((node) => node.textContent)).toEqual(['+ne']);
    const page = show('nothing changed');
    expect(page.querySelector('.well')).toBeNull();
    expect(page.querySelector('pre.hljs code')).toHaveTextContent('nothing changed');
  });
});

describe('MarkdownRenderer code fences', () => {
  it.each(['text', 'plaintext', 'txt', 'console', 'output', 'log', 'java', 'c', 'toml'])(
    'leaves a %s fence plain',
    (language) => {
      const code = fence(language, OUTPUT);
      expect(code.querySelector('span')).toBeNull();
      expect(code.textContent).toBe(OUTPUT);
    },
  );

  it('still colours a registered language', () => {
    const code = fence('ts', 'const a = 1; // note');
    expect(code.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(code.querySelector('.hljs-comment')).not.toBeNull();
  });

  it('shows entities and markup in a plain fence literally', () => {
    const body = 'a &lt; b ?x=1&copy=2 <b>bold</b>';
    const code = fence('text', body);
    expect(code.textContent).toBe(body);
    expect(code.querySelector('b')).toBeNull();
  });

  it('shows entities in a coloured fence literally', () => {
    const body = '<p>&amp; &lt;</p>';
    expect(fence('html', body).textContent).toBe(body);
  });
});
