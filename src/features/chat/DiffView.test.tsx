import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DiffView } from './DiffView';

const lines = (root: HTMLElement) => [...root.querySelectorAll('.well-line')].map((line) => line.textContent);

describe('DiffView', () => {
  it('stands the lines in one column, marked by what became of them', () => {
    const { container } = render(<DiffView oldText={'a\nb\nc'} newText={'a\nx\nc\nd'} filePath="src/a.ts" />);
    expect(lines(container)).toEqual([' a', '-b', '+x', ' c', '+d']);
    expect([...container.querySelectorAll<HTMLElement>('.well-line')].map((line) => line.dataset.change)).toEqual([undefined, 'removed', 'added', undefined, 'added']);
    expect(screen.getByLabelText('2 added, 1 removed')).toHaveTextContent('+2 -1');
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('shows entities and markup literally', () => {
    const { container } = render(<DiffView oldText={'const s = "&lt;div&gt;";'} newText={'const s = "<b>p</b> & more";'} />);
    expect(lines(container)).toEqual(['-const s = "&lt;div&gt;";', '+const s = "<b>p</b> & more";']);
    expect(container.querySelector('b')).toBeNull();
  });

  it('folds what did not change, and opens it when pressed', () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const { container } = render(<DiffView oldText={before} newText={before.replace('line 15', 'new')} />);
    expect(lines(container)).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: '12 unchanged lines' }));
    expect(lines(container)).toHaveLength(21);
  });

  it('shows the start of a long one, and all of it when pressed', () => {
    const { container } = render(<DiffView oldText="" newText={Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n')} />);
    expect(lines(container)).toHaveLength(61);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 200 lines' }));
    expect(lines(container)).toHaveLength(200);
  });
});
