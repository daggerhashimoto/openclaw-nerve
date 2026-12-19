import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useKeyboardCenter } from './useKeyboardCenter';

class FakeViewport extends EventTarget {
  constructor(public height: number, public offsetTop = 0, public scale = 1) { super(); }
}

function stubViewport(height: number, offsetTop = 0, scale = 1) {
  const viewport = new FakeViewport(height, offsetTop, scale);
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 800);
  return viewport;
}

function stubDesktop(matches: boolean) {
  const query = Object.assign(new EventTarget(), { matches });
  vi.stubGlobal('matchMedia', () => query);
  return query;
}

const centered = (px: number, room: number) => ({
  '--note-center': `calc(${px}px + (env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)) / 2)`,
  '--note-room': `${room}px`,
});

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
    expect(result.current).toEqual(centered(250, 460));
    act(() => {
      viewport.offsetTop = 60;
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toEqual(centered(290, 460));
    act(() => {
      viewport.height = 800;
      viewport.offsetTop = 0;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBeUndefined();
  });

  it('counts more than 80 px as a keyboard and no less', () => {
    stubViewport(720);
    expect(renderHook(() => useKeyboardCenter()).result.current).toBeUndefined();
    stubViewport(719);
    expect(renderHook(() => useKeyboardCenter()).result.current).toEqual(centered(359.5, 719));
  });

  it('ignores a pinch zoom, which shrinks the visual viewport without a keyboard', () => {
    stubViewport(400, 120, 2);
    expect(renderHook(() => useKeyboardCenter()).result.current).toBeUndefined();
  });

  it('stays out of the way where the box opens at the palette height, and follows that rule', () => {
    stubViewport(460);
    const desktop = stubDesktop(true);
    const { result } = renderHook(() => useKeyboardCenter());
    expect(result.current).toBeUndefined();
    act(() => {
      desktop.matches = false;
      desktop.dispatchEvent(new Event('change'));
    });
    expect(result.current).toEqual(centered(230, 460));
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
