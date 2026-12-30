// Font definitions for Nerve UI
//
// The UI and headings are drawn in the system's own interface face by default: SF on the Mac, the
// platform's fallback elsewhere. IBM Plex Mono keeps the times, paths and commands. The stacks are
// the --font-* tokens in src/index.css. A pick in Settings replaces the system face only;
// named font choices stay available.

export type FontName =
  | 'atkinson-hyperlegible'
  | 'instrument-sans'
  | 'space-grotesk'
  | 'jetbrains-mono'
  | 'atkinson-next'
  | 'inter'
  | 'dm-sans'
  | 'ibm-plex-sans'
  | 'source-sans-3'
  | 'lora'
  | 'source-serif-4'
  | 'fira-code'
  | 'ibm-plex-mono';

export interface Font {
  name: FontName;
  label: string;
  family: string;
  googleFontsUrl?: string;
}

/**
 * The system interface face. The id dates from when the default was Atkinson
 * and then iA Writer Quattro S; it is kept so stored values keep working.
 */
export const DEFAULT_FONT: FontName = 'atkinson-hyperlegible';

export const fonts: Record<FontName, Font> = {
  'atkinson-hyperlegible': {
    name: 'atkinson-hyperlegible',
    label: 'System default',
    family:
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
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
  inter: {
    name: 'inter',
    label: 'Inter',
    family: "'Inter', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Inter:ital@0;1&display=swap',
  },
  'dm-sans': {
    name: 'dm-sans',
    label: 'DM Sans',
    family: "'DM Sans', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=DM+Sans:ital@0;1&display=swap',
  },
  'ibm-plex-sans': {
    name: 'ibm-plex-sans',
    label: 'IBM Plex Sans',
    family: "'IBM Plex Sans', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:ital@0;1&display=swap',
  },
  'source-sans-3': {
    name: 'source-sans-3',
    label: 'Source Sans 3',
    family: "'Source Sans 3', 'Helvetica Neue', Arial, sans-serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Source+Sans+3:ital@0;1&display=swap',
  },
  lora: {
    name: 'lora',
    label: 'Lora',
    family: "'Lora', Georgia, 'Times New Roman', serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Lora:ital@0;1&display=swap',
  },
  'source-serif-4': {
    name: 'source-serif-4',
    label: 'Source Serif 4',
    family: "'Source Serif 4', Georgia, 'Times New Roman', serif",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Source+Serif+4:ital@0;1&display=swap',
  },
  'fira-code': {
    name: 'fira-code',
    label: 'Fira Code',
    family: "'Fira Code', 'IBM Plex Mono', 'Cascadia Code', 'Consolas', monospace",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Fira+Code&display=swap',
  },
  'ibm-plex-mono': {
    name: 'ibm-plex-mono',
    label: 'IBM Plex Mono',
    family: "'IBM Plex Mono', 'Cascadia Code', 'Consolas', monospace",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:ital@0;1&display=swap',
  },
};

/** All available font names as a typed array. */
export const fontNames = Object.keys(fonts) as FontName[];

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
 * clears the system tracking, and lazy-loads the face. Mono is never user-set, so any inline
 * --font-mono left over from older builds is cleared either way.
 */
export function applyFont(fontName: FontName): void {
  const font = fonts[fontName];
  if (!font) return;

  const root = document.documentElement;
  root.style.removeProperty('--font-mono');

  if (fontName === DEFAULT_FONT) {
    root.style.removeProperty('--font-sans');
    root.style.removeProperty('--font-heading');
    root.style.removeProperty('--track-text');
    root.style.removeProperty('--track-reading');
    return;
  }

  previewFont(fontName);

  root.style.setProperty('--font-sans', font.family);
  root.style.setProperty('--font-heading', font.family);
  root.style.setProperty('--track-text', '0em');
  root.style.setProperty('--track-reading', '0em');
}

/** Load Plex Mono, once. Code, measures and the wordmark use it on every screen; main.tsx calls it. */
export function loadPlexFonts(): void {
  previewFont('ibm-plex-mono');
}

/** The text size until somebody picks one. Everything is drawn at 15 (`--u`, and the widths in rem) and grows and shrinks with it. */
export const DEFAULT_FONT_SIZE = 13;
