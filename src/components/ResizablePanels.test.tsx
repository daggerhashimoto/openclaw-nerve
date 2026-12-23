import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResizablePanels, type RightColumn } from './ResizablePanels';

const column = (rest: Partial<RightColumn> = {}): RightColumn => ({
  width: 608, usual: () => 608, least: () => 440, most: (room) => room - 520, onChange: vi.fn(), ...rest,
});

let room = 1440;

function renderPanels(props: Partial<React.ComponentProps<typeof ResizablePanels>> = {}) {
  const element = (extra: typeof props = {}) => (
    <ResizablePanels left={<div>chat</div>} right={<div>panel</div>} column={column()} textSize={15} edgeLabel="Panel width" {...props} {...extra} />
  );
  const view = render(element());
  return { ...view, update: (extra: typeof props) => view.rerender(element(extra)) };
}
const aside = () => screen.getByText('panel').closest<HTMLElement>('.columns-right')!;
const width = () => Number(aside().style.getPropertyValue('--column-width'));
const edge = () => screen.getByRole('separator', { name: 'Panel width' });

describe('ResizablePanels', () => {
  beforeEach(() => {
    room = 1440;
    vi.useFakeTimers();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: room, height: 900, x: 0, y: 0, top: 0, left: 0, right: room, bottom: 900, toJSON: () => ({}) }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives the column its width, and never more than leaves the chat its room', () => {
    const { update } = renderPanels();
    expect(width()).toBe(608);
    expect(edge()).toHaveAttribute('aria-valuenow', '608');
    expect(edge()).toHaveAttribute('aria-valuemin', '440');
    expect(edge()).toHaveAttribute('aria-valuemax', '920');
    update({ column: column({ width: 2000 }) });
    expect(width()).toBe(920);
  });

  it('keeps what stands at the left when the column goes: a window that got narrow', () => {
    const { update } = renderPanels({ left: <input aria-label="Message" /> });
    const field = screen.getByLabelText('Message');
    act(() => field.focus());
    update({ right: null });
    expect(screen.queryByText('panel')).toBeNull();
    expect(screen.getByLabelText('Message')).toBe(field);
    expect(field).toHaveFocus();
    update({});
    expect(width()).toBe(608);
    expect(field).toHaveFocus();
  });

  it('counts in design pixels, so a larger text leaves less room for the column', () => {
    renderPanels({ textSize: 24, column: column({ width: 608 }) });
    // 1440 at a text size of 24 are 900 design pixels: too few for both, so the column is as narrow as it gets
    expect(width()).toBe(440);
  });

  it('follows the pointer once a frame without a render, and keeps the width when the edge is let go', () => {
    const onChange = vi.fn();
    renderPanels({ column: column({ onChange }) });
    fireEvent.pointerDown(edge(), { button: 0, pointerId: 1, clientX: 832 });
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 782 });
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 732 });
    expect(width()).toBe(608);
    act(() => { vi.advanceTimersByTime(20); });
    expect(width()).toBe(708);
    expect(onChange).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe('col-resize');
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 0 });
    fireEvent.pointerUp(edge(), { pointerId: 1 });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(920);
    expect(width()).toBe(920);
    expect(document.body.style.cursor).toBe('');
  });

  it('moves by 24 with the arrow keys, to the ends with Home and End, and back with Enter and a double click', () => {
    const onChange = vi.fn();
    renderPanels({ column: column({ width: 700, onChange }) });
    for (const [key, to] of [['ArrowLeft', 724], ['ArrowRight', 676], ['Home', 920], ['End', 440], ['Enter', 608]] as const) {
      fireEvent.keyDown(edge(), { key });
      expect(onChange).toHaveBeenLastCalledWith(to);
    }
    onChange.mockClear();
    fireEvent.doubleClick(edge());
    expect(onChange).toHaveBeenCalledWith(608);
    onChange.mockClear();
    fireEvent.keyDown(edge(), { key: 'ArrowLeft', altKey: true });
    fireEvent.keyDown(edge(), { key: 'a' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('has no edge while its width is fixed', () => {
    renderPanels({ column: column({ width: 360, least: () => 360, most: () => 360, onChange: undefined }) });
    expect(width()).toBe(360);
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it('slides to a width that was set, but not after a drag or when the window changes', () => {
    const { update } = renderPanels({ column: column({ width: 360 }) });
    update({ column: column({ width: 608 }) });
    expect(aside().dataset.moves).toBe('');
    act(() => { vi.advanceTimersByTime(300); });
    expect(aside().dataset.moves).toBeUndefined();

    fireEvent.pointerDown(edge(), { button: 0, pointerId: 1, clientX: 832 });
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 782 });
    fireEvent.pointerUp(edge(), { pointerId: 1 });
    update({ column: column({ width: 658 }) });
    expect(aside().dataset.moves).toBeUndefined();
    expect(width()).toBe(658);
  });

  it('gives the column the whole room, with the chat still mounted out of sight', () => {
    const { update } = renderPanels({ nodes: <i data-testid="node" /> });
    expect(screen.getByTestId('node')).toBeInTheDocument();
    const chat = screen.getByText('chat');
    update({ whole: true });
    expect(screen.getByText('chat')).toBe(chat);
    expect(chat.closest('.columns')).toHaveAttribute('data-whole');
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.queryByTestId('node')).toBeNull();
  });

  it('leaves the page as it was when it goes in the middle of a drag', () => {
    const { unmount } = renderPanels();
    fireEvent.pointerDown(edge(), { button: 0, pointerId: 1, clientX: 832 });
    expect(document.body.style.userSelect).toBe('none');
    unmount();
    expect(document.body.style.userSelect).toBe('');
  });
});
