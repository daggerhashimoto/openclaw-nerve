/**
 * The nerve-rich-output skill teaches agents syntax by example. These tests run
 * every example in it through the real parsers and renderer, so the skill cannot
 * drift from the code: an example that Nerve would not draw fails here.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';

vi.mock('@/lib/highlight', () => ({
  hljs: { highlightElement: vi.fn(), getLanguage: vi.fn(() => null), highlightAuto: vi.fn(() => ({ value: '' })) },
}));
vi.mock('@/lib/sanitize', () => ({ sanitizeHtml: vi.fn((html: string) => html) }));
vi.mock('./CodeBlockActions', () => ({ CodeBlockActions: () => null }));

import { extractChartMarkers } from '@/features/charts/extractCharts';
import { extractImages } from '@/features/chat/extractImages';
import { MarkdownRenderer } from './MarkdownRenderer';
import { parseBarsSpec } from './barsSpec';
import { parseFlowSpec } from './flowSpec';

// Vitest runs from the repository root.
const skillFile = (name: string) => readFileSync(resolve(process.cwd(), 'skills/nerve-rich-output', name), 'utf-8');

/** The bodies of the fenced blocks with the given language (or none), outer four-backtick fences included. */
function fencedBlocks(markdown: string, language: string): string[] {
  const blocks: string[] = [];
  const pattern = /^(`{3,4})(\S*)\n([\s\S]*?)\n\1$/gm;
  for (const match of markdown.matchAll(pattern)) {
    if (match[2] === language) blocks.push(match[3]);
  }
  return blocks;
}

const SKILL = skillFile('SKILL.md');
const FLOW_REFERENCE = skillFile('references/flow.md');
const CHARTS_REFERENCE = skillFile('references/charts.md');

describe('nerve-rich-output examples', () => {
  it('has flow examples that parse and draw', () => {
    // A flow example sits inside a four-backtick fence so that its own fence shows.
    const inner = [SKILL, FLOW_REFERENCE].flatMap((text) =>
      fencedBlocks(text, '').flatMap((block) => fencedBlocks(block, 'flow')),
    );
    expect(inner.length).toBeGreaterThanOrEqual(2);
    for (const source of inner) {
      expect(parseFlowSpec(source), source.slice(0, 40)).toMatchObject({ ok: true });
    }
  });

  it('has a bars example that parses and draws as a bar list', () => {
    const sources = fencedBlocks(SKILL, '').flatMap((block) => fencedBlocks(block, 'bars'));
    expect(sources.length).toBeGreaterThanOrEqual(1);
    for (const source of sources) {
      const parsed = parseBarsSpec(source);
      expect(parsed, source.slice(0, 40)).toMatchObject({ ok: true });
      // The example uses the features the section teaches: unit, sort, a colour, a note and a source.
      expect(parsed.ok && parsed.spec.sort).toBe('desc');
      expect(parsed.ok && parsed.spec.items.some((item) => item.color)).toBe(true);
      expect(parsed.ok && parsed.spec.sources).toHaveLength(1);
      const { container } = render(<MarkdownRenderer content={'```bars\n' + source + '\n```'} />);
      expect(container.querySelector('figure.markdown-bars')).not.toBeNull();
    }
  });

  it('has chart examples that Nerve extracts as charts', () => {
    const lines = [SKILL, CHARTS_REFERENCE]
      .flatMap((text) => text.split('\n'))
      // The syntax line with `<type>` is a template, not an example.
      .filter((line) => line.startsWith('[chart:{') && !line.includes('<type>'));
    expect(lines.length).toBeGreaterThanOrEqual(6);

    const types = new Set<string>();
    for (const line of lines) {
      const { charts, cleaned } = extractChartMarkers(line);
      expect(charts, line).toHaveLength(1);
      expect(cleaned).toBe('');
      types.add(charts[0].type);
    }
    // `area` takes the shape of `line` and has no example of its own.
    expect([...types].sort()).toEqual(['bar', 'candle', 'line', 'pie', 'tv']);
  });

  it('has a Maps example that becomes a map, and a template of the same shape', () => {
    const example = /^(https:\/\/www\.google\.com\/maps\/embed\?pb=\S+-74\.0445\S+)$/m.exec(SKILL)?.[1] ?? '';
    expect(example).not.toBe('');
    const { container } = render(<MarkdownRenderer content={`A sentence.\n\n${example}`} embedGoogleMaps />);
    expect(container.querySelector('iframe[title="Google Maps"]')).not.toBeNull();

    const template = /^(https:\/\/www\.google\.com\/maps\/embed\?pb=\S+<EXTENT>\S+)$/m.exec(SKILL)?.[1] ?? '';
    const filled = template.replace('<EXTENT>', '800').replace('<LNG>', '2.2945').replace('<LAT>', '48.8584');
    const rendered = render(<MarkdownRenderer content={filled} embedGoogleMaps />);
    expect(rendered.container.querySelector('iframe[title="Google Maps"]')).not.toBeNull();
  });

  it('has image examples that Nerve extracts', () => {
    const markdownImage = extractImages('![Chart of results](/tmp/results.png)');
    const mediaLine = extractImages('MEDIA: /tmp/results.png');
    expect(markdownImage.images).toHaveLength(1);
    expect(mediaLine.images).toHaveLength(1);
    expect(SKILL).toContain('![Chart of results](/tmp/results.png)');
    expect(SKILL).toContain('MEDIA: /tmp/results.png');
  });

  it('has math and disclosure examples that render', () => {
    const math = fencedBlocks(SKILL, '').find((block) => block.includes('\\frac')) ?? '';
    const typeset = render(<MarkdownRenderer content={math} />);
    expect(typeset.container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    expect(typeset.container.querySelector('.katex-error')).toBeNull();

    const details = fencedBlocks(SKILL, '').find((block) => block.startsWith('<details>')) ?? '';
    const disclosure = render(<MarkdownRenderer content={details} />);
    expect(disclosure.container.querySelector('details > summary')?.textContent).toBe('Full output (84 lines)');
    expect(disclosure.container.querySelector('details strong')?.textContent).toBe('bold');
  });

  it('has a path example whose paths become links', () => {
    const example = fencedBlocks(SKILL, '').find((block) => block.includes('/workspace/projects/launch/plan.md`')) ?? '';
    const { container } = render(
      <MarkdownRenderer content={example} pathLinkPrefixes={['/workspace/']} onOpenWorkspacePath={() => {}} />,
    );
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/workspace/projects/launch/plan.md');
    expect(hrefs).toContain('/workspace/projects/launch/numbers.csv');
  });
});
