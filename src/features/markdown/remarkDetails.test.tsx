/** Tests for <details> disclosures in MarkdownRenderer (remarkDetails). */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';

// highlight.js escapes the code it returns; the stand-in does the same.
vi.mock('@/lib/highlight', () => ({
  hljs: {
    highlightElement: vi.fn(),
    getLanguage: vi.fn(() => null),
    highlightAuto: vi.fn((code: string) => ({
      value: code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    })),
  },
}));

vi.mock('@/lib/sanitize', () => ({
  sanitizeHtml: vi.fn((html: string) => html),
}));

vi.mock('./CodeBlockActions', () => ({
  CodeBlockActions: () => null,
}));

import { MarkdownRenderer } from './MarkdownRenderer';

function renderMarkdown(content: string) {
  const { container } = render(<MarkdownRenderer content={content} />);
  return container;
}

/** The element names in the rendered tree, to prove nothing but the allowed ones appeared. */
function elementNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('*')).map((el) => el.tagName.toLowerCase());
}

describe('details disclosures', () => {
  describe('shapes an agent writes', () => {
    it('renders the GitHub form: tags on their own lines, a blank line before the content', () => {
      const container = renderMarkdown(
        '<details>\n<summary>More **detail**</summary>\n\nInner **bold** text\n\n- one\n- two\n\n```js\nconst x = 1;\n```\n\n</details>\n\nAfter',
      );

      const details = container.querySelector('details');
      expect(details).not.toBeNull();
      expect(details).not.toHaveAttribute('open');
      expect(details?.querySelector(':scope > summary')?.textContent).toBe('More detail');
      expect(details?.querySelector(':scope > summary strong')?.textContent).toBe('detail');
      expect(details?.querySelector('p strong')?.textContent).toBe('bold');
      expect(Array.from(details?.querySelectorAll('li') ?? []).map((li) => li.textContent)).toEqual(['one', 'two']);
      expect(details?.querySelector('pre code')?.textContent).toContain('const x = 1;');
      expect(container.textContent).not.toContain('<details>');
      expect(container.textContent).not.toContain('</details>');
      // The text after the disclosure is outside it.
      expect(details?.textContent).not.toContain('After');
      expect(container.querySelector('p:last-child')?.textContent).toBe('After');
    });

    it('renders the summary and the opening tag on one line, content after a blank line', () => {
      const container = renderMarkdown('<details><summary>Logs</summary>\n\nLine **one**\n\n</details>');

      const details = container.querySelector('details');
      expect(details?.querySelector('summary')?.textContent).toBe('Logs');
      expect(details?.querySelector('strong')?.textContent).toBe('one');
    });

    it('renders a summary that sits in its own block after the opening tag', () => {
      const container = renderMarkdown('<details>\n\n<summary>Own block</summary>\n\nBody text\n\n</details>');

      const details = container.querySelector('details');
      expect(details?.querySelector(':scope > summary')?.textContent).toBe('Own block');
      expect(details?.textContent).toContain('Body text');
      expect(container.textContent).not.toContain('<summary>');
    });

    it('renders text that follows the summary line without a blank line', () => {
      const container = renderMarkdown('<details>\n<summary>S</summary>\nRight after **summary**\n\nsecond paragraph\n\n</details>');

      const details = container.querySelector('details');
      expect(details?.querySelector('summary')?.textContent).toBe('S');
      expect(details?.querySelector('strong')?.textContent).toBe('summary');
      expect(details?.textContent).toContain('second paragraph');
    });

    it('renders a single line with markdown inside', () => {
      const container = renderMarkdown('<details><summary>One line</summary>Inner **bold** and `code`</details>');

      const details = container.querySelector('details');
      expect(details?.querySelector('summary')?.textContent).toBe('One line');
      expect(details?.querySelector('strong')?.textContent).toBe('bold');
      expect(details?.querySelector('code')?.textContent).toBe('code');
      expect(container.textContent).not.toContain('<details>');
    });

    it('renders a tight block with a list and a code fence inside', () => {
      const container = renderMarkdown(
        '<details>\n<summary>Tight</summary>\n- a\n- b\n\n</details>',
      );
      expect(container.querySelector('details summary')?.textContent).toBe('Tight');
      expect(Array.from(container.querySelectorAll('details li')).map((li) => li.textContent)).toEqual(['a', 'b']);

      const fenced = renderMarkdown('<details>\n<summary>Code</summary>\n```js\nconst y = 2;\n```\n</details>');
      expect(fenced.querySelector('details pre code')?.textContent).toContain('const y = 2;');
    });

    it('renders a disclosure with no summary and one that starts open', () => {
      const bare = renderMarkdown('<details>\n\nJust a body\n\n</details>');
      expect(bare.querySelector('details')).not.toBeNull();
      expect(bare.querySelector('details summary')).toBeNull();
      expect(bare.querySelector('details')?.textContent).toContain('Just a body');

      const open = renderMarkdown('<details open>\n<summary>Open</summary>\n\nShown\n\n</details>');
      expect(open.querySelector('details')).toHaveAttribute('open');
    });

    it('nests disclosures and leaves headings inside them with their ids', () => {
      const container = renderMarkdown(
        '<details>\n<summary>Outer</summary>\n\n## Inner heading\n\n<details>\n<summary>Inner</summary>\n\nDeep **text**\n\n</details>\n\n</details>',
      );

      const outer = container.querySelector('details');
      expect(outer?.querySelector(':scope > summary')?.textContent).toBe('Outer');
      expect(outer?.querySelector(':scope > h2')).toHaveAttribute('id', 'inner-heading');
      const inner = outer?.querySelector('details');
      expect(inner?.querySelector(':scope > summary')?.textContent).toBe('Inner');
      expect(inner?.querySelector('strong')?.textContent).toBe('text');
      expect(container.querySelectorAll('details')).toHaveLength(2);
    });

    it('nests a tight disclosure inside a tight disclosure', () => {
      const container = renderMarkdown(
        '<details><summary>A</summary><details><summary>B</summary>deep</details></details>',
      );
      expect(container.querySelectorAll('details')).toHaveLength(2);
      expect(container.querySelector('details details summary')?.textContent).toBe('B');
    });

    it('works inside a list item and a block quote', () => {
      const listed = renderMarkdown('- item\n\n  <details>\n  <summary>In a list</summary>\n\n  Body\n\n  </details>');
      expect(listed.querySelector('li details summary')?.textContent).toBe('In a list');

      const quoted = renderMarkdown('> <details>\n> <summary>Quoted</summary>\n>\n> Body\n>\n> </details>');
      expect(quoted.querySelector('blockquote details summary')?.textContent).toBe('Quoted');
    });

    it('renders math inside a disclosure', () => {
      const container = renderMarkdown('<details>\n<summary>Math</summary>\n\n$x^2$\n\n</details>');
      expect(container.querySelector('details .katex')).not.toBeNull();
    });
  });

  describe('input that stays text', () => {
    it('leaves a disclosure that is never closed as text', () => {
      const container = renderMarkdown('<details>\n<summary>Open ended</summary>\n\nStill streaming');

      expect(container.querySelector('details')).toBeNull();
      expect(container.textContent).toContain('<details>');
      expect(container.textContent).toContain('Still streaming');
    });

    it('leaves a closing tag with no opening tag as text', () => {
      const container = renderMarkdown('Some text\n\n</details>');

      expect(container.querySelector('details')).toBeNull();
      expect(container.textContent).toContain('</details>');
    });

    it('leaves a summary outside a disclosure as text', () => {
      const container = renderMarkdown('<summary>Alone</summary>');

      expect(container.querySelector('summary')).toBeNull();
      expect(container.textContent).toContain('<summary>Alone</summary>');
    });

    it('does not treat an inline <details> in a sentence as a disclosure', () => {
      const container = renderMarkdown('Use <details>like this</details> in prose.');

      expect(container.querySelector('details')).toBeNull();
      expect(container.textContent).toContain('<details>like this</details>');
    });

    it('leaves two disclosures on one line as text, not one disclosure with the second one\'s tags in its body', () => {
      const container = renderMarkdown(
        '<details><summary>a</summary>x</details> y <details><summary>b</summary>z</details>',
      );

      expect(container.querySelector('details')).toBeNull();
      expect(container.textContent).toContain('</details> y <details>');
    });

    it('leaves a disclosure that opens a second one and never closes itself as text', () => {
      const container = renderMarkdown('<details><summary>a</summary> <details><summary>b</summary>z</details>');

      expect(container.querySelector('details')).toBeNull();
      expect(container.textContent).toContain('<details><summary>a</summary> <details>');
    });

    it('does not read a details tag inside a code fence or code span', () => {
      const fenced = renderMarkdown('```html\n<details><summary>x</summary>y</details>\n```');
      expect(fenced.querySelector('details')).toBeNull();
      expect(fenced.textContent).toContain('<details>');

      const inline = renderMarkdown('Write `<details>` then `</details>`.');
      expect(inline.querySelector('details')).toBeNull();
    });
  });

  describe('unsafe HTML stays inert', () => {
    it('does not match a details tag that carries any attribute but open', () => {
      for (const tag of [
        '<details ontoggle="alert(1)">',
        '<details onclick="alert(1)">',
        '<details open ontoggle="alert(1)">',
        '<details style="position:fixed">',
        '<details class="x" open>',
        '<details open="open">',
      ]) {
        const container = renderMarkdown(`${tag}\n<summary>S</summary>\n\nBody\n\n</details>`);

        expect(container.querySelector('details'), tag).toBeNull();
        expect(container.querySelector('[ontoggle], [onclick], [style]'), tag).toBeNull();
        expect(container.textContent, tag).toContain('<details');
      }

      const single = renderMarkdown('<details onclick="alert(1)"><summary>S</summary>Body</details>');
      expect(single.querySelector('details')).toBeNull();
      expect(single.textContent).toContain('onclick');
    });

    it('does not match a summary tag that carries attributes', () => {
      const container = renderMarkdown('<details><summary onclick="alert(1)">S</summary>Body</details>');

      expect(container.querySelector('[onclick]')).toBeNull();
      expect(container.querySelector('summary')).toBeNull();
    });

    it('renders script, iframe and event-handler markup inside a disclosure as text', () => {
      const container = renderMarkdown(
        '<details>\n<summary>Hostile</summary>\n\n<script>alert(1)</script>\n\n<iframe src="https://evil.test"></iframe>\n\n<img src=x onerror=alert(1)>\n\n</details>',
      );

      expect(container.querySelector('details')).not.toBeNull();
      expect(container.querySelector('script, iframe, img')).toBeNull();
      expect(container.querySelector('[onerror]')).toBeNull();
      expect(container.textContent).toContain('<script>alert(1)</script>');
      expect(container.textContent).toContain('<iframe');
      expect(container.textContent).toContain('onerror=alert(1)');
      expect(new Set(elementNames(container)).has('script')).toBe(false);
    });

    it('renders the same markup inside a tight disclosure as text', () => {
      const container = renderMarkdown(
        '<details><summary>Tight</summary><script>alert(1)</script><img src=x onerror=alert(1)></details>',
      );

      expect(container.querySelector('details')).not.toBeNull();
      expect(container.querySelector('script, img')).toBeNull();
      expect(container.querySelector('[onerror]')).toBeNull();
      expect(container.textContent).toContain('<script>');
    });

    it('keeps other tags in a summary as text', () => {
      const container = renderMarkdown(
        '<details><summary><b onmouseover="alert(1)">Bold</b> <img src=x onerror=alert(1)></summary>Body</details>',
      );

      const summary = container.querySelector('summary');
      expect(summary).not.toBeNull();
      expect(summary?.querySelector('b, img')).toBeNull();
      expect(container.querySelector('[onmouseover], [onerror]')).toBeNull();
      expect(summary?.textContent).toContain('<b onmouseover="alert(1)">');
    });

    it('does not turn a javascript: link inside a disclosure into a live link', () => {
      const container = renderMarkdown(
        '<details>\n<summary>Links</summary>\n\n[click](javascript:alert(1)) and <a href="javascript:alert(2)">raw</a>\n\n</details>',
      );

      const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
      expect(hrefs.every((href) => !href.toLowerCase().startsWith('javascript:'))).toBe(true);
      expect(container.querySelector('a[href^="javascript"]')).toBeNull();
      expect(container.textContent).toContain('<a href="javascript:alert(2)">');
    });

    it('creates no element outside the markdown set, for any of these inputs', () => {
      const inputs = [
        '<details><summary>x</summary><svg onload=alert(1)></svg></details>',
        '<details>\n<summary>x</summary>\n\n<form action="/x"><input name=a></form>\n\n</details>',
        '<details open><summary>x</summary><style>body{display:none}</style></details>',
        '<DETAILS><SUMMARY>x</SUMMARY>body</DETAILS>',
      ];
      for (const input of inputs) {
        const names = new Set(elementNames(renderMarkdown(input)));
        for (const forbidden of ['script', 'iframe', 'svg', 'form', 'input', 'style', 'img']) {
          expect(names.has(forbidden), `${forbidden} in ${input}`).toBe(false);
        }
      }
    });
  });
});
