/** Tests for FileContentView with the real highlighter. */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { FileContentView } from './FileContentView';

const JSDOC = ['/**', ' * Adds two numbers.', ' * @param a first', ' */', 'export const add = 1;'].join('\n');

describe('FileContentView', () => {
  it('colours every line of a multi-line comment', () => {
    const { container } = render(<FileContentView content={JSDOC} filePath="src/add.ts" />);

    const codes = container.querySelectorAll('.file-content-line code');
    expect(codes).toHaveLength(5);
    for (let i = 0; i < 4; i++) {
      expect(codes[i].querySelector('.hljs-comment')).not.toBeNull();
    }
    expect(codes[4].querySelector('.hljs-comment')).toBeNull();
  });
});
