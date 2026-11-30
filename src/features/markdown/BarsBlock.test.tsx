/** Tests for the bars fence renderer and its MarkdownRenderer integration. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@/lib/highlight', () => ({
  hljs: {
    getLanguage: vi.fn(() => null),
    highlightAuto: vi.fn((code: string) => ({
      value: code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    })),
    highlightElement: vi.fn(),
  },
}));

vi.mock('@/lib/sanitize', () => ({
  sanitizeHtml: vi.fn((html: string) => html),
}));

vi.mock('./CodeBlockActions', () => ({
  CodeBlockActions: () => null,
}));

import { MarkdownRenderer } from './MarkdownRenderer';
import { BarsBlock } from './BarsBlock';
import { BARS_SAMPLE_JSON, BARS_SAMPLE_MARKDOWN } from './barsSample';
import { parseBarsSpec, type BarsSpec } from './barsSpec';

function specOf(value: unknown): BarsSpec {
  const parsed = parseBarsSpec(typeof value === 'string' ? value : JSON.stringify(value));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.spec;
}

const SAMPLE = specOf(BARS_SAMPLE_JSON);

// The list writes numbers in the reader's locale, so the figures below are read in en-US, whatever this machine uses.
beforeEach(() => {
  const toLocaleString = Number.prototype.toLocaleString;
  vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number, _locales, options) {
    return toLocaleString.call(this, 'en-US', options);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function fills(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.markdown-bars-fill'));
}

describe('BarsBlock', () => {
  it('renders the title, every label with its value and unit, and the note', () => {
    render(<BarsBlock spec={SAMPLE} />);

    expect(screen.getByText('Sugar per 100 ml')).toBeInTheDocument();
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Sprite3.80\u00A0g',
      '7UP3.70\u00A0g',
      'Coca-Cola3.65\u00A0g',
      'Dr Pepper3.50\u00A0g',
      'Club soda3.25\u00A0g',
    ]);
    expect(screen.getByText(/Approximate industry figures/)).toBeInTheDocument();
  });

  it('fills each track to value over max', () => {
    const { container } = render(<BarsBlock spec={SAMPLE} />);

    expect(fills(container).map((fill) => fill.style.width)).toEqual(['95%', '92.5%', '91.25%', '87.5%', '81.25%']);
  });

  it('fills against the largest value when max is absent, and stops at the track end', () => {
    const { container } = render(
      <BarsBlock spec={specOf({ items: [{ label: 'A', value: 50 }, { label: 'B', value: 100 }, { label: 'C', value: 0 }] })} />,
    );
    expect(fills(container).map((fill) => fill.style.width)).toEqual(['50%', '100%', '0%']);

    const over = render(<BarsBlock spec={specOf({ max: 4, items: [{ label: 'A', value: 9 }] })} />);
    expect(fills(over.container)[0].style.width).toBe('100%');
  });

  it('draws the default fill from the stylesheet, a hex colour inline, and a token as its variable', () => {
    const { container } = render(
      <BarsBlock
        spec={specOf({
          items: [
            { label: 'Plain', value: 1 },
            { label: 'Hex', value: 1, color: '#E41E2B' },
            { label: 'Short hex', value: 1, color: '#abc' },
            { label: 'Chart', value: 1, color: 'chart-3' },
            { label: 'Accent', value: 1, color: 'accent' },
            { label: 'Muted', value: 1, color: 'muted' },
          ],
        })}
      />,
    );
    const [plain, hex, shortHex, chart, accent, muted] = fills(container);

    expect(plain.style.backgroundColor).toBe('');
    expect(hex.style.backgroundColor).toBe('rgb(228, 30, 43)');
    expect(shortHex.style.backgroundColor).toBe('rgb(170, 187, 204)');
    expect(chart.getAttribute('style')).toContain('var(--color-chart-3)');
    expect(accent.getAttribute('style')).toContain('var(--color-primary)');
    expect(muted.getAttribute('style')).toContain('var(--color-muted-foreground)');
  });

  it('lets no hostile colour reach a style attribute', () => {
    const hostile = [
      'url(javascript:alert(1))',
      'red; position: fixed; inset: 0',
      '#fff; background: url(https://evil.test/x)',
      'var(--anything)',
    ];
    const { container } = render(
      <BarsBlock spec={specOf({ items: hostile.map((color, i) => ({ label: `Item ${i}`, value: 1, color })) })} />,
    );

    for (const fill of fills(container)) {
      const style = fill.getAttribute('style') ?? '';
      expect(style).toBe('width: 100%;');
    }
    expect(container.innerHTML).not.toMatch(/evil\.test|javascript:|position: fixed/);
  });

  it('is a figure named by its title, holding a list whose bars are hidden from assistive tech', () => {
    const { container } = render(<BarsBlock spec={SAMPLE} />);

    expect(screen.getByRole('figure', { name: 'Sugar per 100 ml' })).toBeInTheDocument();
    expect(screen.getByRole('list')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    const tracks = Array.from(container.querySelectorAll('.markdown-bars-track'));
    expect(tracks).toHaveLength(5);
    tracks.forEach((track) => expect(track).toHaveAttribute('aria-hidden', 'true'));
  });

  it('names an untitled figure as a bar list, and has no footer without a note or sources', () => {
    const { container } = render(<BarsBlock spec={specOf({ items: [{ label: 'A', value: 1 }] })} />);

    expect(screen.getByRole('figure', { name: 'Bar list' })).toBeInTheDocument();
    expect(container.querySelector('.markdown-bars-foot')).toBeNull();
    expect(container.querySelector('figcaption')).toBeNull();
  });

  it('keeps a long label on one line with its full text as a tooltip', () => {
    const long = 'A very long label that would otherwise wrap and push the value off its line';
    render(<BarsBlock spec={specOf({ items: [{ label: long, value: 1 }] })} />);

    expect(screen.getByText(long)).toHaveAttribute('title', long);
    expect(screen.getByText(long)).toHaveClass('markdown-bars-label');
  });

  it('uses renderText for labels, the title, the note and the source titles', () => {
    render(<BarsBlock spec={SAMPLE} renderText={(text) => <mark className="search-highlight">{text}</mark>} />);

    const marked = Array.from(document.querySelectorAll('mark.search-highlight')).map((mark) => mark.textContent);
    expect(marked).toEqual(expect.arrayContaining(['Sugar per 100 ml', 'Sprite', 'Club soda', 'Power Brands +1']));
    expect(marked).toContain(SAMPLE.note);
  });
});

describe('BarsBlock sources chip', () => {
  it('reads "<first title> +N" and starts closed', () => {
    render(<BarsBlock spec={SAMPLE} />);

    const chip = screen.getByRole('button', { name: 'Power Brands +1' });
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows just the title for one source, and counts every other source', () => {
    const one = render(<BarsBlock spec={specOf({ items: [{ label: 'A', value: 1 }], sources: [{ title: 'Only', url: 'https://example.com' }] })} />);
    expect(screen.getByRole('button', { name: 'Only' })).toBeInTheDocument();
    one.unmount();

    render(
      <BarsBlock
        spec={specOf({
          items: [{ label: 'A', value: 1 }],
          sources: [1, 2, 3, 4].map((n) => ({ title: `S${n}`, url: `https://example.com/${n}` })),
        })}
      />,
    );
    expect(screen.getByRole('button', { name: 'S1 +3' })).toBeInTheDocument();
  });

  it('opens a list of links that open in a new tab without an opener', () => {
    render(<BarsBlock spec={SAMPLE} />);

    const chip = screen.getByRole('button', { name: 'Power Brands +1' });
    fireEvent.click(chip);

    expect(chip).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list', { name: 'Sources' });
    expect(chip).toHaveAttribute('aria-controls', list.id);
    const links = within(list).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/power-brands-sugar',
      'https://example.com/beverage-review',
    ]);
    links.forEach((link) => {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });
    expect(within(list).getByText('Beverage Review')).toBeInTheDocument();
    expect(within(list).getAllByText('example.com')).toHaveLength(2);
  });

  it('toggles on a second click', () => {
    render(<BarsBlock spec={SAMPLE} />);
    const chip = screen.getByRole('button', { name: 'Power Brands +1' });

    fireEvent.click(chip);
    fireEvent.click(chip);

    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('closes on Escape, hands focus back to the chip, and keeps the key from going further', () => {
    const onKeyDown = vi.fn();
    render(
      <div onKeyDown={onKeyDown}>
        <BarsBlock spec={SAMPLE} />
      </div>,
    );
    const chip = screen.getByRole('button', { name: 'Power Brands +1' });
    fireEvent.click(chip);
    const link = screen.getAllByRole('link')[0];
    link.focus();

    fireEvent.keyDown(link, { key: 'Escape' });

    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.activeElement).toBe(chip);
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('claims Escape from the app\'s own shortcut only while the list is open', () => {
    const { container } = render(<BarsBlock spec={SAMPLE} />);
    const chip = screen.getByRole('button', { name: 'Power Brands +1' });

    expect(container.querySelector('[data-owns-escape]')).toBeNull();
    fireEvent.click(chip);
    expect(chip.closest('[data-owns-escape]')).not.toBeNull();
    fireEvent.click(chip);
    expect(container.querySelector('[data-owns-escape]')).toBeNull();
  });

  it('leaves Escape alone while the list is closed', () => {
    const onKeyDown = vi.fn();
    render(
      <div onKeyDown={onKeyDown}>
        <BarsBlock spec={SAMPLE} />
      </div>,
    );

    fireEvent.keyDown(screen.getByRole('button', { name: 'Power Brands +1' }), { key: 'Escape' });

    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it('lets no hostile url reach an href', () => {
    render(
      <BarsBlock
        spec={specOf({
          items: [{ label: 'A', value: 1 }],
          sources: [
            { title: 'Bad 1', url: 'javascript:alert(1)' },
            { title: 'Bad 2', url: 'data:text/html,<script>alert(1)</script>' },
            { title: 'Good', url: 'https://example.com/ok' },
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Good' }));

    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['https://example.com/ok']);
    expect(document.body.innerHTML).not.toMatch(/javascript:|data:text/);
  });

  it('shows no chip when every source was dropped', () => {
    render(<BarsBlock spec={specOf({ items: [{ label: 'A', value: 1 }], sources: [{ title: 'Bad', url: 'javascript:alert(1)' }] })} />);

    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('MarkdownRenderer bars fences', () => {
  it('renders a valid bars fence as a figure without a wrapping pre', () => {
    const { container } = render(<MarkdownRenderer content={BARS_SAMPLE_MARKDOWN} />);

    expect(container.querySelector('figure.markdown-bars')).toBeTruthy();
    expect(container.querySelector('pre')).toBeNull();
    expect(screen.getByText('Dr Pepper')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Power Brands +1' })).toBeInTheDocument();
  });

  it('keeps the figure inline, between the paragraphs around it', () => {
    const { container } = render(
      <MarkdownRenderer content={`Before the list.\n\n${BARS_SAMPLE_MARKDOWN}\n\nAfter the list.`} />,
    );

    const children = Array.from(container.querySelector('.markdown-content')?.children ?? []);
    expect(children.map((child) => child.tagName.toLowerCase())).toEqual(['p', 'figure', 'p']);
    expect(children[0].textContent).toBe('Before the list.');
    expect(children[2].textContent).toBe('After the list.');
  });

  it('falls back to a normal code block for unparseable JSON, with the raw source', () => {
    const source = '{\n  "items": [\n    { "label": "A", "value": 1 },\n}';
    const { container } = render(<MarkdownRenderer content={'```bars\n' + source + '\n```'} />);

    expect(container.querySelector('figure.markdown-bars')).toBeNull();
    const pre = container.querySelector('pre.hljs');
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toContain('"label": "A"');
    expect(pre?.textContent).toContain('bars');
  });

  it('falls back to a code block for a structurally invalid spec', () => {
    const source = JSON.stringify({ items: [{ label: 'A', value: -1 }] });
    const { container } = render(<MarkdownRenderer content={'```bars\n' + source + '\n```'} />);

    expect(container.querySelector('figure.markdown-bars')).toBeNull();
    expect(container.querySelector('pre.hljs')?.textContent).toContain('"value":-1');
  });

  it('keeps a bars-json fence on the code path', () => {
    const { container } = render(
      <MarkdownRenderer content={'```bars-json\n{"items":[{"label":"A","value":1}]}\n```'} />,
    );

    expect(container.querySelector('figure.markdown-bars')).toBeNull();
    expect(container.querySelector('pre.hljs')).toBeTruthy();
  });

  it('shows a fence that is still streaming as code, without a figure or an error', () => {
    for (const partial of [
      '```bars\n{"title":"Sugar","items":[{"label":"Spr',
      '```bars\n{"title":"Sugar","items":[{"label":"Sprite","value":3.8},',
      '```bars\n',
    ]) {
      const { container, unmount } = render(<MarkdownRenderer content={`Intro\n\n${partial}`} />);

      expect(container.querySelector('figure.markdown-bars'), partial).toBeNull();
      expect(container.querySelector('pre.hljs'), partial).toBeTruthy();
      expect(container.querySelector('p')?.textContent).toBe('Intro');
      unmount();
    }
  });

  it('draws no hostile colour or link out of a message', () => {
    const content = '```bars\n' + JSON.stringify({
      items: [{ label: 'A', value: 1, color: 'url(javascript:alert(1))' }],
      sources: [{ title: 'Bad', url: 'javascript:alert(1)' }],
    }) + '\n```';
    const { container } = render(<MarkdownRenderer content={content} />);

    expect(container.querySelector('figure.markdown-bars')).toBeTruthy();
    expect(container.querySelector('.markdown-bars-fill')?.getAttribute('style')).toBe('width: 100%;');
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  it('marks the labels a message search matches', () => {
    const { container } = render(<MarkdownRenderer content={BARS_SAMPLE_MARKDOWN} searchQuery="pepper" />);

    const marks = Array.from(container.querySelectorAll('mark.search-highlight'));
    expect(marks.map((mark) => mark.textContent)).toEqual(['Pepper']);
    expect(marks[0].closest('.markdown-bars-label')?.textContent).toBe('Dr Pepper');
  });

  it('leaves other fences alone', () => {
    const { container } = render(<MarkdownRenderer content={'```js\nconst x = 1;\n```'} />);

    expect(container.querySelector('figure.markdown-bars')).toBeNull();
    expect(container.querySelector('pre.hljs')).toBeTruthy();
  });

  it('puts no fixed width on the figure, so a 375px column fits without scrolling', () => {
    const { container } = render(
      <div style={{ width: 375 }}>
        <MarkdownRenderer content={BARS_SAMPLE_MARKDOWN} />
      </div>,
    );
    const figure = container.querySelector<HTMLElement>('figure.markdown-bars');

    expect(figure).toBeTruthy();
    expect(figure?.className).not.toMatch(/overflow-x/);
    expect(figure?.querySelectorAll('[style*="min-width"], [style*="width: "]:not(.markdown-bars-fill)')).toHaveLength(0);
  });
});
