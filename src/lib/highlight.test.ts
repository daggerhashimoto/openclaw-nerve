/** Tests for the highlight.js helpers, against the real highlight.js (nothing mocked). */
import { describe, expect, it } from 'vitest';
import { highlightCodeLines, splitHighlightedLines } from './highlight';

/** Parse one line of highlighted HTML the way the browser will, to prove its tags are balanced. */
function parse(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

describe('splitHighlightedLines', () => {
  it('closes the open spans at the end of a line and reopens them on the next', () => {
    expect(splitHighlightedLines('a<span class="c">x\ny\nz</span>b')).toEqual([
      'a<span class="c">x</span>',
      '<span class="c">y</span>',
      '<span class="c">z</span>b',
    ]);
  });

  it('keeps nested spans in order', () => {
    expect(splitHighlightedLines('<span class="o"><span class="i">x\ny</span> z\nw</span>')).toEqual([
      '<span class="o"><span class="i">x</span></span>',
      '<span class="o"><span class="i">y</span> z</span>',
      '<span class="o">w</span>',
    ]);
  });

  it('leaves an empty line empty, even inside an open span', () => {
    expect(splitHighlightedLines('<span class="c">x\n\ny</span>\n')).toEqual([
      '<span class="c">x</span>',
      '',
      '<span class="c">y</span>',
      '',
    ]);
  });

  it('gives one entry per line break plus one', () => {
    expect(splitHighlightedLines('')).toEqual(['']);
    expect(splitHighlightedLines('a\nb\nc')).toHaveLength(3);
  });
});

describe('highlightCodeLines', () => {
  it('colours every line of a block comment', () => {
    const code = ['/**', ' * Adds two numbers.', ' */', 'const a = 1;'].join('\n');
    const lines = highlightCodeLines(code, 'typescript');

    expect(lines).toHaveLength(4);
    for (const line of lines.slice(0, 3)) {
      const el = parse(line);
      expect(el.querySelector('.hljs-comment')).not.toBeNull();
      expect(el.textContent).not.toBe('');
    }
    expect(parse(lines[1]).querySelector('.hljs-comment')?.textContent).toBe(' * Adds two numbers.');
    // The line after the comment is code again, not comment.
    expect(parse(lines[3]).querySelector('.hljs-comment')).toBeNull();
    expect(parse(lines[3]).querySelector('.hljs-keyword')?.textContent).toBe('const');
  });

  it('colours every line of a multi-line template literal, including its ${} parts', () => {
    const code = ['const s = `first', 'second ${name}', 'third`;'].join('\n');
    const lines = highlightCodeLines(code, 'typescript');

    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(parse(line).querySelector('.hljs-string')).not.toBeNull();
    }
    expect(parse(lines[1]).querySelector('.hljs-subst')?.textContent).toContain('name');
  });

  it('colours every line of a Python docstring', () => {
    const code = ['def f():', '    """one', '    two', '    three"""', '    return 1'].join('\n');
    const lines = highlightCodeLines(code, 'python');

    expect(lines).toHaveLength(5);
    for (const line of lines.slice(1, 4)) {
      expect(parse(line).querySelector('.hljs-string')).not.toBeNull();
    }
  });

  it('keeps the source text of every line', () => {
    const code = ['/*', '', ' a < b && c', '*/'].join('\n');
    const lines = highlightCodeLines(code, 'typescript');
    expect(lines.map((line) => parse(line).textContent)).toEqual(code.split('\n'));
  });

  it('leaves a blank line inside a comment empty so the view can show a placeholder', () => {
    const lines = highlightCodeLines('/*\n\n*/', 'typescript');
    expect(lines[1]).toBe('');
  });

  it('returns escaped plain lines for a language it does not know', () => {
    const lines = highlightCodeLines('a < b\nc', 'java');
    expect(lines).toEqual(['a &lt; b', 'c']);
  });

  it('shows entity text in a file literally, with a known language', () => {
    const lines = highlightCodeLines('const s = "&lt;div&gt;";', 'typescript');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('&amp;lt;div&amp;gt;');
    expect(parse(lines[0]).textContent).toBe('const s = "&lt;div&gt;";');
  });

  it('shows entity text in a file literally, with no language', () => {
    const lines = highlightCodeLines('const s = "&lt;div&gt;";', '');
    expect(lines).toEqual(['const s = "&amp;lt;div&amp;gt;";']);
    expect(parse(lines[0]).textContent).toBe('const s = "&lt;div&gt;";');
  });

  it('shows entity text in a file literally, with a language it does not know', () => {
    const lines = highlightCodeLines('x = "&lt;&amp;&quot;&#39;"', 'java');
    expect(parse(lines[0]).textContent).toBe('x = "&lt;&amp;&quot;&#39;"');
  });

  it('keeps a lone ampersand as it is', () => {
    for (const lang of ['typescript', 'java', '']) {
      const lines = highlightCodeLines('a & b && c', lang);
      expect(parse(lines[0]).textContent).toBe('a & b && c');
    }
  });
});
