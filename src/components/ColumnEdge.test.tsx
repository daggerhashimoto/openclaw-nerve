import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ColumnEdge } from './ColumnEdge';

function renderEdge(width = 248, textSize = 15) {
  const onDrag = vi.fn();
  const onChange = vi.fn();
  render(<ColumnEdge label="Width of the files" width={width} least={160} most={400} usual={248} textSize={textSize} onDrag={onDrag} onChange={onChange} />);
  return { edge: screen.getByRole('separator', { name: 'Width of the files' }), onDrag, onChange };
}

describe('ColumnEdge', () => {
  it('follows the pointer and keeps the width where it is let go', () => {
    const { edge, onDrag, onChange } = renderEdge();
    fireEvent.pointerDown(edge, { pointerId: 1, button: 0, clientX: 248 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 300 });
    expect(onDrag).toHaveBeenLastCalledWith(300);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 900 });
    fireEvent.pointerUp(edge, { pointerId: 1 });
    expect(onChange).toHaveBeenCalledWith(400);
    expect(document.body.style.cursor).toBe('');
  });

  it('measures in text of the size it has', () => {
    const { edge, onDrag } = renderEdge(248, 30);
    fireEvent.pointerDown(edge, { pointerId: 1, button: 0, clientX: 0 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 40 });
    expect(onDrag).toHaveBeenLastCalledWith(268);
  });

  it('does all of it from the keyboard, and goes back to the usual width', () => {
    const { edge, onChange } = renderEdge(390);
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter']) fireEvent.keyDown(edge, { key });
    fireEvent.doubleClick(edge);
    expect(onChange.mock.calls.flat()).toEqual([366, 400, 160, 400, 248, 248]);
  });
});
