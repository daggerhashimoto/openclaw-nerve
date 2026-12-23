import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactUpTo, FILES_WIDTH, useFilesColumn } from './useFilesColumn';

let windowWidth = 1920;
const listeners = new Set<() => void>();

function resizeTo(width: number) {
  windowWidth = width;
  act(() => { for (const listener of listeners) listener(); });
}

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  windowWidth = 1920;
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return windowWidth <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1]); },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => vi.unstubAllGlobals());

const agents = { compact: false, panelOpen: false, textSize: 15 };
const panel = { ...agents, panelOpen: true };

function mount(options = agents) {
  return renderHook((props: typeof agents) => useFilesColumn(props), { initialProps: options });
}

describe('compactUpTo', () => {
  it('is 900, and more where larger text leaves no room for the chat beside the agents', () => {
    expect([10, 15, 16].map(compactUpTo)).toEqual([900, 900, 900]);
    expect(compactUpTo(24)).toBe(1345);
  });
});

describe('useFilesColumn', () => {
  it('stands beside the chat from 1240 on, and steps aside below', () => {
    windowWidth = 1240;
    const { result } = mount();
    expect(result.current.shown).toBe(true);
    resizeTo(1239);
    expect(result.current.shown).toBe(false);
    resizeTo(1240);
    expect(result.current.shown).toBe(true);
  });

  it('steps aside for a panel below 1600, and is back when the panel closes', () => {
    windowWidth = 1440;
    const { result, rerender } = mount();
    rerender(panel);
    expect(result.current.shown).toBe(false);
    rerender(agents);
    expect(result.current.shown).toBe(true);
    windowWidth = 1600;
    rerender(panel);
    resizeTo(1600);
    expect(result.current.shown).toBe(true);
  });

  it('comes back with one press, and the next panel puts it away again', () => {
    windowWidth = 1440;
    const { result, rerender } = mount(panel);
    act(() => result.current.toggle());
    expect(result.current.shown).toBe(true);
    expect(result.current.over).toBe(false);
    rerender(agents);
    rerender(panel);
    expect(result.current.shown).toBe(false);
  });

  it('keeps what was brought back when the panel beside it closes', () => {
    windowWidth = 1200;
    const { result, rerender } = mount(panel);
    act(() => result.current.setShown(true));
    rerender(agents);
    expect(result.current.shown).toBe(true);
  });

  it('remembers only what the operator chose in a wide window', () => {
    const { result } = mount();
    act(() => result.current.setShown(false));
    expect(localStorage.getItem('nerve-file-tree-collapsed')).toBe('true');
    resizeTo(1000);
    act(() => result.current.setShown(true));
    expect(result.current.shown).toBe(true);
    expect(localStorage.getItem('nerve-file-tree-collapsed')).toBe('true');
    resizeTo(1920);
    expect(result.current.shown).toBe(false);
  });

  it('lies over the chat where the chat would be narrower than 480', () => {
    windowWidth = 1088;
    const { result } = mount();
    expect(result.current.over).toBe(false);
    resizeTo(1087);
    expect(result.current.over).toBe(true);
  });

  it.each([1600, 1800, 1920])('never lies over the chat by itself, beside a panel of any width, at %i', (width) => {
    windowWidth = width;
    localStorage.setItem('nerve-file-tree-width', '400');
    const { result } = mount(panel);
    expect(result.current).toMatchObject({ shown: true, over: false });
  });

  it('measures the window in text of its own size', () => {
    windowWidth = 1440;
    const { result, rerender } = mount();
    rerender({ ...agents, textSize: 24 });
    expect(result.current.shown).toBe(false);
    expect(result.current.over).toBe(true);
    rerender({ ...agents, textSize: 10 });
    expect(result.current.shown).toBe(true);
  });

  it('is a closed drawer on a compact layout, whatever was chosen before', () => {
    const { result, rerender } = mount();
    rerender({ ...agents, compact: true });
    expect(result.current.shown).toBe(false);
    act(() => result.current.setShown(true));
    expect(result.current.shown).toBe(true);
    expect(result.current.over).toBe(false);
    rerender(agents);
    expect(result.current.shown).toBe(true);
    rerender({ ...agents, compact: true });
    expect(result.current.shown).toBe(false);
  });

  it('keeps a width between 160 and 400', () => {
    localStorage.setItem('nerve-file-tree-width', 'wide');
    const { result } = mount();
    expect(result.current.width).toBe(FILES_WIDTH);
    act(() => result.current.setWidth(90));
    expect(result.current.width).toBe(160);
    act(() => result.current.setWidth(1000));
    expect(result.current.width).toBe(400);
    expect(localStorage.getItem('nerve-file-tree-width')).toBe('400');
  });
});
