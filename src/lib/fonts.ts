// Font definitions for Nerve UI
//
// Three faces in every theme, all at weight 400: IBM Plex Serif for titles, asks, cards and names,
// iA Writer Quattro S for reading and controls, IBM Plex Mono for times, paths and commands. The
// stacks are the --font-* tokens in src/index.css. A pick in Settings replaces Quattro only.

export type FontName = 'atkinson-hyperlegible' | 'instrument-sans' | 'space-grotesk' | 'jetbrains-mono' | 'atkinson-next';

export interface Font {
  name: FontName;
  label: string;
  family: string;
  googleFontsUrl?: string;
}

/**
 * The default face, iA Writer Quattro S. The id dates from when the default was Atkinson; it is
 * kept so stored values keep working.
 */
export const DEFAULT_FONT: FontName = 'atkinson-hyperlegible';

export const fonts: Record<FontName, Font> = {
  'atkinson-hyperlegible': {
    name: 'atkinson-hyperlegible',
    label: 'Nerve default',
    family: "'iA Writer Quattro S', 'IBM Plex Sans', 'Helvetica Neue', Arial, sans-serif",
  },
  'instrument-sans': {
    name: 'instrument-sans',
    label: 'Instrument Sans',
    family: "'Instrument Sans', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Instrument+Sans:ital@0;1&display=swap',
  },
  'space-grotesk': {
    name: 'space-grotesk',
    label: 'Space Grotesk',
    family: "'Space Grotesk', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Space+Grotesk&display=swap',
  },
  'jetbrains-mono': {
    name: 'jetbrains-mono',
    label: 'JetBrains Mono',
    family: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Consolas', monospace",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital@0;1&display=swap',
  },
  'atkinson-next': {
    name: 'atkinson-next',
    label: 'Atkinson Hyperlegible',
    family: "'Atkinson Hyperlegible Next', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Next:ital@0;1&display=swap',
  },
};

/** All available font names as a typed array. */
export const fontNames = Object.keys(fonts) as FontName[];

/** The two Plex faces at weight 400, upright and italic. Quattro is self-hosted (index.css @font-face). */
const PLEX_FONTS_URL =
  'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:ital@0;1&family=IBM+Plex+Serif:ital@0;1&display=swap';

// Track which fonts have been loaded
const loadedFonts = new Set<string>();

// Lazy-load a font from Google Fonts
function loadGoogleFont(url: string): void {
  if (loadedFonts.has(url)) return;

  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  document.head.appendChild(link);
  loadedFonts.add(url);
}

/** Load a selected face for a sample without changing the app's font. */
export function previewFont(name: FontName): void {
  const url = fonts[name]?.googleFontsUrl;
  if (url) loadGoogleFont(url);
}

/**
 * Apply a font choice to the document root.
 * The default clears the inline tokens so index.css decides; an explicit pick sets --font-sans and
 * takes Quattro's tight tracking away, and lazy-loads the face. Serif and mono are never user-set,
 * so any inline --font-mono left over from older builds is cleared either way.
 */
export function applyFont(fontName: FontName): void {
  const font = fonts[fontName];
  if (!font) return;

  const root = document.documentElement;
  root.style.removeProperty('--font-mono');

  if (fontName === DEFAULT_FONT) {
    root.style.removeProperty('--font-sans');
    root.style.removeProperty('--track-text');
    root.style.removeProperty('--track-reading');
    return;
  }

  previewFont(fontName);

  root.style.setProperty('--font-sans', font.family);
  root.style.setProperty('--track-text', '0em');
  root.style.setProperty('--track-reading', '0em');
}

/** Load the two Plex faces, once. Every theme and every first screen uses them; main.tsx calls it. */
export function loadPlexFonts(): void {
  loadGoogleFont(PLEX_FONTS_URL);
}

/** The text size until somebody picks one. Everything is drawn at 15 (`--u`, and the widths in rem) and grows and shrinks with it. */
export const DEFAULT_FONT_SIZE = 13;
