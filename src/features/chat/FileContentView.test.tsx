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

  it('shows entity text in a file literally', () => {
    const { container } = render(
      <FileContentView content={'const s = "&lt;div&gt;";\nplain &amp; text'} filePath="src/s.ts" />,
    );
    const codes = container.querySelectorAll('.file-content-line code');
    expect(codes[0].textContent).toBe('const s = "&lt;div&gt;";');
    expect(codes[1].textContent).toBe('plain &amp; text');
  });

  it('shows entity text literally in a file with no known language', () => {
    const { container } = render(<FileContentView content={'a &lt; b & c'} filePath="notes.unknownext" />);
    expect(container.querySelector('.file-content-line code')?.textContent).toBe('a &lt; b & c');
  });
});
