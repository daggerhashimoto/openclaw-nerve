import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * jsdom does not run stylesheets, so these read index.css itself: the live pane's motion rules are
 * the contract between MorphPane, MetaSwap and the two ways to hold them still.
 */
const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

/** The body of the block that opens at `header`, braces balanced. */
function blockAfter(header: string): string {
  const start = css.indexOf(header);
  if (start < 0) throw new Error(`index.css has no ${header}`);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(css.indexOf('{', start) + 1, i);
    }
  }
  throw new Error(`index.css leaves ${header} open`);
}

const keyframeNames = Array.from(css.matchAll(/@keyframes\s+((?:pane|meta-swap)-[\w-]+)/g), (match) => match[1]);

describe('the live pane stylesheet', () => {
  it('animates only transform and opacity, with filter only in the text swap', () => {
    expect(keyframeNames).toEqual(expect.arrayContaining(['pane-turn', 'pane-fill', 'pane-write', 'pane-pop-a', 'pane-pop-b', 'meta-swap-out', 'meta-swap-in']));
    for (const name of keyframeNames) {
      const properties = Array.from(blockAfter(`@keyframes ${name}`).matchAll(/([a-z-]+)\s*:/g), (match) => match[1]);
      const allowed = name.startsWith('meta-swap') ? ['transform', 'opacity', 'filter'] : ['transform'];
      expect(properties.length, name).toBeGreaterThan(0);
      for (const property of properties) expect(allowed, `${name}: ${property}`).toContain(property);
    }
  });

  it('keeps thinking, writing and a tool call moving for as long as each lasts', () => {
    expect(css).toMatch(/\.pane-morph\[data-activity="thinking"\] \.pane-turn \{[^}]*animation: pane-turn [^;]*infinite;/);
    expect(css).toMatch(/\.pane-morph\[data-activity="streaming"\] \.pane-pop \{[^}]*animation: pane-write [^;]*infinite;/);
    expect(css).toMatch(/\.pane-morph\[data-activity="tool"\] \.pane-fill \{[^}]*animation: pane-fill [^;]*infinite;/);
    // The gauge's loop starts and ends on an empty track, so it repeats without a seam.
    const fill = blockAfter('@keyframes pane-fill');
    expect(fill).toMatch(/0% \{ transform: translateY\(100%\); \}/);
    expect(fill).toMatch(/100% \{ transform: translateY\(-100%\); \}/);
    // The writing rhythm only draws the pill in, so it never leaves its slot.
    const write = blockAfter('@keyframes pane-write');
    for (const [, scale] of write.matchAll(/scaleX\(([\d.]+)\)/g)) expect(Number(scale)).toBeLessThanOrEqual(1);
  });

  it('rides two springs, X at 340ms and Y at 440ms, as linear() easings', () => {
    expect(css).toMatch(/\.pane-morph \.pane-sx \{[^}]*transition: transform 340ms var\(--spring-x\)/);
    expect(css).toMatch(/\.pane-morph \.pane-sy \{[^}]*transition: transform 440ms var\(--spring-y\)/);
    const supports = blockAfter('@supports (transition-timing-function: linear(0, 1))');
    expect(supports).toMatch(/--spring-x: linear\(/);
    expect(supports).toMatch(/--spring-y: linear\(/);
  });

  it('settles the springs with at most 1.5% overshoot', () => {
    const supports = blockAfter('@supports (transition-timing-function: linear(0, 1))');
    for (const name of ['--spring-x', '--spring-y']) {
      const points = supports.match(new RegExp(`${name}: linear\\(([^)]*)\\)`))![1].split(',').map(Number);
      expect(points[0]).toBe(0);
      expect(points[points.length - 1]).toBe(1);
      expect(Math.max(...points)).toBeLessThanOrEqual(1.0151);
    }
  });

  it.each([
    ['reduced motion', blockAfter('@media (prefers-reduced-motion: reduce) {\n  .pane-morph .pane-turn'), ''],
    ['performance mode', css, 'html[data-performance="on"] '],
  ])('holds every shape still under %s', (_name, source, prefix) => {
    const has = (selector: string) => source.includes(`${prefix}${selector}`);
    // Each animated part loses its animation, so no state is left half-run by the global 0.001s rule
    for (const part of ['.pane-morph .pane-turn', '.pane-morph .pane-pop', '.pane-morph .pane-fill', '.meta-swap-in', '.meta-swap-out']) {
      expect(has(part), part).toBe(true);
    }
    expect(source).toMatch(/animation: none !important;/);
    // The springs and fades are instant, and each silhouette is a still one
    for (const part of ['.pane-morph .pane-sx', '.pane-morph .pane-sy', '.pane-morph .pane-body', '.pane-morph .pane-track']) {
      expect(has(part), part).toBe(true);
    }
    expect(has('.pane-morph[data-activity="streaming"] { --pane-w: 0.714286; }')).toBe(true);
    expect(has('.pane-morph .pane-fill { transform: scaleY(0.5); }')).toBe(true);
    expect(has('.meta-swap-out { display: none; }')).toBe(true);
  });

  it('keeps each activity a different silhouette', () => {
    const shapes = new Map<string, string>();
    for (const activity of ['thinking', 'streaming', 'tool']) {
      const rule = css.match(new RegExp(`\\.pane-morph\\[data-activity="${activity}"\\] \\{([^}]*)\\}`))![1];
      shapes.set(activity, rule.replace(/\s+/g, ' ').trim());
    }
    expect(new Set(shapes.values()).size).toBe(3);
    expect(shapes.get('thinking')).toContain('--pane-w: 0.571429');
    expect(shapes.get('thinking')).toContain('--pane-h: 0.571429');
    expect(shapes.get('streaming')).toContain('--pane-h: 0.428571');
    expect(shapes.get('tool')).toContain('--pane-w: 0.428571');
    expect(shapes.get('tool')).toContain('--pane-h: 1');
  });
});
