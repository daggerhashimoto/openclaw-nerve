import { useEffect, useState, type CSSProperties } from 'react';

/**
 * Where a phone's note box should sit while the on-screen keyboard is up: the middle of what is
 * still visible. Android shrinks the layout viewport for the keyboard (`interactive-widget`), so
 * the dialog's own 50% is already right there and this returns nothing. iOS leaves the layout
 * viewport alone and only shrinks the visual viewport, so the box would sit behind the keyboard.
 */
export function useKeyboardCenter(): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties>();

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      // A visual viewport this much shorter than the layout one means a keyboard, not a zoom.
      const covered = window.innerHeight - viewport.height;
      setStyle(covered > 80 ? {
        '--note-center': `${viewport.offsetTop + viewport.height / 2}px`,
        '--note-room': `${viewport.height}px`,
      } as CSSProperties : undefined);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);

  return style;
}
