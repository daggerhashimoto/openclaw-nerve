/** Tests for DiffView with the real highlighter. */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { DiffView } from './DiffView';

const JSDOC = ['/**', ' * Adds two numbers.', ' * @param a first', ' */', 'export const add = 1;'].join('\n');

describe('DiffView', () => {
  it('colours every line of a multi-line comment on both sides', () => {
    const { container } = render(
      <DiffView oldText={JSDOC} newText={JSDOC.replace('1;', '2;')} filePath="src/add.ts" />,
    );

    for (const panel of ['.diff-panel-old', '.diff-panel-new']) {
      const codes = container.querySelectorAll(`${panel} .diff-line code`);
      // Four unchanged comment lines, then the changed line (a removed and an added row on both sides).
      expect(codes).toHaveLength(6);
      for (let i = 0; i < 4; i++) {
        expect(codes[i].querySelector('.hljs-comment')).not.toBeNull();
      }
      expect(codes[4].querySelector('.hljs-comment')).toBeNull();
    }
  });
});
