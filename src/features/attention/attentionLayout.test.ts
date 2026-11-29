/**
 * The board's grid lives in CSS, which jsdom does not lay out, so these read the rules: the rail
 * width, and a desk facade row that shares the board's columns (cells over the work column, the
 * words over the rail), and a phone row of name and cells.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8');

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`No rule for ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}

describe('the board layout', () => {
  it('widens the rail with the viewport, between 22rem and 28rem', () => {
    expect(rule('.attention-board')).toContain('--attention-rail: clamp(22rem, 26vw, 28rem);');
    expect(css).toMatch(/@container \(min-width: 54rem\) \{\s*\.attention-grid \{\s*grid-template-columns: minmax\(0, 1fr\) var\(--attention-rail\);/);
  });

  it('gives a desk facade row a fixed name, cells over the rest of the work column, and the words over the rail', () => {
    expect(rule('.facade-ruler,\n.facade-row')).toContain('grid-template-columns: var(--facade-name) minmax(0, 1fr) calc(var(--facade-end) + var(--attention-gap));');
    expect(css).toMatch(/@container \(min-width: 54rem\) \{\s*\.facade \{\s*--facade-end: var\(--attention-rail\);/);
    // Cells share the width evenly, and the ruler's labels sit on the same tracks.
    expect(rule('.facade-cells')).toContain('grid-template-columns: repeat(var(--facade-cells), minmax(0, 1fr));');
    expect(rule('.facade-cell')).toContain('width: 100%;');
  });

  it('gives a phone facade row the name and 44px tall cells on one line', () => {
    expect(rule('.facade-phone .facade-ruler,\n.facade-phone .facade-row')).toContain('grid-template-columns: var(--facade-name) minmax(0, 1fr);');
    expect(rule('.facade-phone')).toContain('--facade-cell-h: 2.933rem;');
  });
});
