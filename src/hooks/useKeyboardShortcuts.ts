import { useEffect, useCallback, useRef } from 'react';

export interface ShortcutConfig {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  handler: () => void;
  preventDefault?: boolean;
  /** If true, the shortcut only fires when no input/textarea is focused */
  global?: boolean;
  /** If true, the shortcut is skipped when a CodeMirror editor is focused */
  skipInEditor?: boolean;
  /**
   * If true, the shortcut waits until the page's own handlers have had the key, and stands down
   * when one of them used it (called preventDefault or stopped it). For Escape, which a dialog,
   * drawer, menu or field closes on first. Other shortcuts run before the page sees the key.
   */
  yieldToSurfaces?: boolean;
  /**
   * Checked once the keys match: false leaves the key press to the page as if the shortcut were not
   * registered. For a shortcut that applies only in some places or only while it has something to do.
   */
  when?: (event: KeyboardEvent) => boolean;
}

/**
 * Global keyboard shortcuts hook.
 * - `meta` matches Cmd (Mac) or Ctrl (Win/Linux)
 * - Shortcuts are disabled when typing in inputs unless `global: true`
 */
export function useKeyboardShortcuts(shortcuts: ShortcutConfig[]) {
  // Use ref to avoid recreating listener on every render
  const shortcutsRef = useRef(shortcuts);
  
  useEffect(() => {
    shortcutsRef.current = shortcuts;
  }, [shortcuts]);

  const handleKeyDown = useCallback((e: KeyboardEvent, afterPage: boolean) => {
    if (afterPage && e.defaultPrevented) return;
    // An input method has these keys: Escape drops a suggestion there, and must not stop a reply.
    if (typeof e.key !== 'string' || e.isComposing) return;
    const isInputFocused = ['INPUT', 'TEXTAREA', 'SELECT'].includes(
      (e.target as HTMLElement)?.tagName
    ) || (e.target as HTMLElement)?.isContentEditable;

    // CodeMirror keeps its own shortcuts (e.g. Cmd+F for search). Surfaces marked data-owns-escape
    // (Attention's inline reply and request-changes fields, the Later menu, the question dock) keep
    // only Escape; Cmd+F still opens chat search.
    const target = e.target as HTMLElement;
    const isInCodeMirror = Boolean(target?.closest?.('.cm-editor'));
    const ownsEscape = Boolean(target?.closest?.('[data-owns-escape]'));

    for (const shortcut of shortcutsRef.current) {
      if (Boolean(shortcut.yieldToSurfaces) !== afterPage) continue;
      // Skip global shortcuts when focused on input (unless explicitly allowed)
      if (shortcut.global && isInputFocused) continue;
      // Let CodeMirror handle its own shortcuts (e.g. Cmd+F for search)
      if (shortcut.skipInEditor && (isInCodeMirror || (ownsEscape && shortcut.key === 'Escape'))) continue;

      const metaMatch = shortcut.meta 
        ? (e.metaKey || e.ctrlKey) 
        : (!e.metaKey || shortcut.ctrl);
      const ctrlMatch = shortcut.ctrl 
        ? e.ctrlKey 
        : (!e.ctrlKey || shortcut.meta);
      const shiftMatch = shortcut.shift ? e.shiftKey : !e.shiftKey;
      const altMatch = shortcut.alt ? e.altKey : !e.altKey;
      const keyMatch = e.key.toLowerCase() === shortcut.key.toLowerCase();

      if (metaMatch && ctrlMatch && shiftMatch && altMatch && keyMatch) {
        if (shortcut.when && !shortcut.when(e)) continue;
        if (shortcut.preventDefault !== false) {
          e.preventDefault();
          e.stopPropagation();
        }
        shortcut.handler();
        return;
      }
    }
  }, []);

  useEffect(() => {
    // Window capture runs before anything else on the page; window bubble runs after all of it.
    const beforePage = (e: KeyboardEvent) => handleKeyDown(e, false);
    const afterPage = (e: KeyboardEvent) => handleKeyDown(e, true);
    window.addEventListener('keydown', beforePage, { capture: true });
    window.addEventListener('keydown', afterPage);
    return () => {
      window.removeEventListener('keydown', beforePage, { capture: true });
      window.removeEventListener('keydown', afterPage);
    };
  }, [handleKeyDown]);
}
