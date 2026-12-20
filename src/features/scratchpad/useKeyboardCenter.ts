import { useEffect, useState, type CSSProperties } from 'react';

/** Where the note box opens at the command palette's height instead of the middle. Keep in step with CaptureDialog. */
const DESKTOP = '(min-width: 640px) and (pointer: fine)';
/** How much of the layout viewport must be covered before it counts as a keyboard. */
const KEYBOARD_MIN = 80;

/**
 * Where a touch screen's note box should sit while the on-screen keyboard is up: the middle of what
 * is still visible. Android shrinks the layout viewport for the keyboard (`interactive-widget`), so
 * the dialog's own 50% is already right there and this returns nothing. iOS leaves the layout
 * viewport alone and only shrinks the visual viewport, so the box would sit behind the keyboard.
 */
export function useKeyboardCenter(): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties>();

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const desktop = typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP) : null;
    const update = () => {
      const covered = window.innerHeight - viewport.height;
      // A pinch zoom shrinks the visual viewport too, but scales it; a keyboard does not.
      const keyboard = covered > KEYBOARD_MIN && (viewport.scale ?? 1) <= 1.01 && !desktop?.matches;
      setStyle(keyboard ? {
        // The keyboard covers the bottom safe area, so only the top safe area shifts the midpoint.
        '--note-center': `calc(${viewport.offsetTop + viewport.height / 2}px + env(safe-area-inset-top, 0px) / 2)`,
        '--note-room': `${viewport.height}px`,
        '--note-bottom-inset': '0px',
      } as CSSProperties : undefined);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    desktop?.addEventListener?.('change', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      desktop?.removeEventListener?.('change', update);
    };
  }, []);

  return style;
}
