/**
 * The Switchboard's grid lives in CSS, which jsdom does not lay out, so these verify the
 * two-column split (Needs you + Completed left, Working slots rack right) and its collapse
 * to one column below 54rem and on phones.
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

describe('the Switchboard layout', () => {
  it('splits into the 1.35fr work column and the >= 22rem Working slots rack at 54rem', () => {
    expect(rule('.attention-board')).toContain('--attention-rail: minmax(22rem, 1fr);');
    expect(css).toMatch(
      /@container \(min-width: 54rem\) \{\s*\.attention-grid \{\s*grid-template-columns: minmax\(0, 1\.35fr\) var\(--attention-rail\);/,
    );
  });

  it('collapses to one column on compact phone layouts', () => {
    expect(rule('.attention-board[data-compact="true"] .attention-grid')).toContain(
      'grid-template-columns: minmax(0, 1fr);',
    );
  });
});
