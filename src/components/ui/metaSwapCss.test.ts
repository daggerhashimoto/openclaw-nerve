import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** jsdom does not run stylesheets, so this reads index.css itself: the rules MetaSwap counts on. */
const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

describe('the text swap stylesheet', () => {
  it('animates only transform, opacity and filter', () => {
    for (const name of ['meta-swap-out', 'meta-swap-in']) {
      const [, body] = css.match(new RegExp(`@keyframes ${name} \\{(.*)\\}\\n`))!;
      const properties = Array.from(body.matchAll(/([a-z-]+)\s*:/g), (match) => match[1]);
      expect(properties.length, name).toBeGreaterThan(0);
      for (const property of properties) expect(['transform', 'opacity', 'filter'], `${name}: ${property}`).toContain(property);
    }
  });

  it('takes the old line away at once under reduced motion and in performance mode', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.meta-swap-out \{ display: none; \}/);
    expect(css).toContain('html[data-performance="on"] .meta-swap-out { display: none; }');
  });
});
