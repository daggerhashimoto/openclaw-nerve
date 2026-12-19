import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useKeyboardCenter } from './useKeyboardCenter';

class FakeViewport extends EventTarget {
  constructor(public height: number, public offsetTop = 0) { super(); }
}

function stubViewport(height: number, offsetTop = 0) {
  const viewport = new FakeViewport(height, offsetTop);
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 800);
  return viewport;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('useKeyboardCenter', () => {
  it('leaves the dialog its own centering while nothing covers the screen', () => {
    stubViewport(800);
    expect(renderHook(() => useKeyboardCenter()).result.current).toBeUndefined();
  });

  it('centers on what the keyboard leaves visible, and follows it as it moves', () => {
    const viewport = stubViewport(800);
    const { result } = renderHook(() => useKeyboardCenter());
    act(() => {
      viewport.height = 460;
      viewport.offsetTop = 20;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual({ '--note-center': '250px', '--note-room': '460px' });
    act(() => {
      viewport.offsetTop = 60;
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toEqual({ '--note-center': '290px', '--note-room': '460px' });
    act(() => {
      viewport.height = 800;
      viewport.offsetTop = 0;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBeUndefined();
  });

  it('ignores a small difference such as a collapsing browser bar', () => {
    stubViewport(740);
    expect(renderHook(() => useKeyboardCenter()).result.current).toBeUndefined();
  });

  it('works without visualViewport and stops listening on unmount', () => {
    vi.stubGlobal('visualViewport', undefined);
    expect(renderHook(() => useKeyboardCenter()).result.current).toBeUndefined();
    const viewport = stubViewport(800);
    const remove = vi.spyOn(viewport, 'removeEventListener');
    renderHook(() => useKeyboardCenter()).unmount();
    expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
  });
});
