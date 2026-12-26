// Theme definitions for Nerve UI
//
// Every theme keeps one meaning for colour, never decoration:
//   live      blue: an agent works on it
//   operator  orange: it waits for the operator
//   red       it failed
// Everything finished or at rest is grey. Solid blue with white letters (primary, or live for
// what is picked) is a thing you press; a tint with blue letters, or a lamp, is work under way.
//
// All themes share one layout, one set of faces and one set of measures. Only the values
// below differ. The surfaces are calm and near-neutral: quiet grounds with a small step between
// them, soft separators, and elevation that falls as a blurred shadow rather than an edge. The
// field you write in carries a faint cool tint, not a panel of its own colour. DESIGN.md says
// what each role is for; themes.contrast.test.ts holds the words to 4.8:1 on the ground and on
// cards.
//
// Workbench Night is the default since 2026-11-15. The 14 community themes, and
// the Classic skin that carried them after the redesign, were retired on
// 2026-11-02; stored values from either era resolve in resolveThemeName().

type BaseTheme = 'nerve-dark' | 'nerve-light' | 'workbench-night' | 'workbench-paper';
type Palette = 'nord' | 'dracula' | 'catppuccin-mocha' | 'tokyo-night' | 'github-light' | 'solarized-light';
export type ThemeName = BaseTheme | `palette-${Palette}`;

/** The palette family of a theme; set as data-world on the document root. It carries no layout. */
export type ThemeWorld = 'night-light' | 'workbench' | Palette;

export interface Theme {
  name: ThemeName;
  label: string;
  /** Value for the root color-scheme and data-theme attribute. */
  scheme: 'dark' | 'light';
  world: ThemeWorld;
  highlight?: BaseTheme;
  colors: Record<string, string>;
}

export const DEFAULT_THEME: ThemeName = 'workbench-night';

/** localStorage key holding the operator's theme. */
export const THEME_STORAGE_KEY = 'oc-theme';

/**
 * Marks the one-time move of a stored Night onto Workbench Night when it became
 * the default. public/theme-boot.js reads the same key and value.
 */
export const THEME_DEFAULT_MIGRATION_KEY = 'oc-theme-default';
export const THEME_DEFAULT_MIGRATION = 'workbench-night-2026-11';

/**
 * Map any stored theme value to a current theme. Values from before the
 * redesign (the unprefixed community theme names) and from the retired Classic
 * skin (their classic- prefixed copies) land by scheme: the light themes map to
 * Daylight, and every dark, missing or unknown value takes the default.
 */
export function resolveThemeName(saved: string | null | undefined): ThemeName {
  if (saved && (themeNames as string[]).includes(saved)) return saved as ThemeName;
  if (saved === 'light' || saved === 'classic-light') return 'nerve-light';
  return DEFAULT_THEME;
}

/**
 * The theme to start with, read from storage and written back resolved.
 *
 * Every load used to write the resolved theme back, so a stored Night cannot
 * tell an operator's pick from the old default. When Workbench Night became the
 * default, a stored Night moves to it once; picking Night again afterwards
 * sticks. Storage that throws (private windows, blocked site data) falls back
 * to the default.
 */
export function loadStoredTheme(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): ThemeName {
  let saved: string | null = null;
  try {
    saved = storage.getItem(THEME_STORAGE_KEY);
  } catch {
    return DEFAULT_THEME;
  }
  let theme = resolveThemeName(saved);
  try {
    if (storage.getItem(THEME_DEFAULT_MIGRATION_KEY) !== THEME_DEFAULT_MIGRATION) {
      if (theme === 'nerve-dark') theme = DEFAULT_THEME;
      storage.setItem(THEME_DEFAULT_MIGRATION_KEY, THEME_DEFAULT_MIGRATION);
    }
    if (saved !== theme) storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage refused the write; the theme still applies for this visit
  }
  return theme;
}

/** Apply a theme by setting CSS custom properties on the document root and loading the matching highlight.js stylesheet. */
export function applyTheme(themeName: ThemeName): void {
  const theme = themes[themeName];
  if (!theme) return;

  const root = document.documentElement;
  Object.entries(theme.colors).forEach(([property, value]) => {
    // Set the --color-* property
    root.style.setProperty(property, value);

    // Also set the base property (without --color- prefix) for :root vars
    // e.g., --color-background -> --background
    if (property.startsWith('--color-')) {
      const baseProperty = '--' + property.slice(8);
      root.style.setProperty(baseProperty, value);
    }
  });
  root.dataset.theme = theme.scheme;
  root.dataset.world = theme.world;
  root.style.colorScheme = theme.scheme;

  // The browser and installed-app bar takes the same ground as the top bar
  let bar = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!bar) {
    bar = document.createElement('meta');
    bar.name = 'theme-color';
    document.head.appendChild(bar);
  }
  bar.content = theme.colors['--color-bar'];

  // Apply highlight.js theme (vendored locally to avoid CDN dependency)
  const existingLink = document.getElementById('hljs-theme') as HTMLLinkElement | null;
  const hljsHref = `/hljs/${theme.highlight ?? theme.name}.min.css`;

  if (existingLink) {
    if (existingLink.getAttribute('href') !== hljsHref) {
      existingLink.href = hljsHref;
    }
  } else {
    const link = document.createElement('link');
    link.id = 'hljs-theme';
    link.rel = 'stylesheet';
    link.href = hljsHref;
    document.head.appendChild(link);
  }
}

const baseThemes: Record<BaseTheme, Theme> = {
  'nerve-dark': {
    name: 'nerve-dark',
    label: 'Night',
    scheme: 'dark',
    world: 'night-light',
    colors: {
      // The sheet and what lies on it
      '--color-background': '#0B0E14',
      // The top bar, the heads of columns and the status bar, and the rule under them
      '--color-bar': '#151923',
      '--color-bar-line': '#262D3B',
      '--color-card': '#10141C',
      '--color-plate': '#151B25',
      '--color-plate-line': '#283140',
      '--color-plate-rest': '#0E1219',
      '--color-popover': '#1B222E',
      '--color-sheet': 'rgba(200, 214, 255, 0.045)',
      '--color-sheet-soft': 'rgba(200, 214, 255, 0.025)',
      '--color-hover': 'rgba(200, 214, 255, 0.08)',
      // Words
      '--color-foreground': '#C7CDD7',
      '--color-heading': '#EDF1F7',
      '--color-muted-foreground': '#8B94A6',
      // Lines
      '--color-border': '#202836',
      '--color-input': '#6C7789',
      '--color-edge': '#3F4859',
      '--color-edge-soft': 'rgba(140, 154, 184, 0.35)',
      '--color-pane-off': '#10141C',
      '--color-pane-edge': '#2C3544',
      // The three states: lamps, and words about them
      '--color-live': '#2C67EF',
      '--color-live-text': '#7FAAFF',
      '--color-operator': '#FFA567',
      '--color-operator-text': '#FFA567',
      // The field while you write in it, and the words on Send
      '--color-written': '#252E3E',
      '--color-send-ink': '#0B0E14',
      '--color-red': '#FF5A5A',
      '--color-red-text': '#FF7D78',
      '--color-red-edge': '#A93A3A',
      '--color-info': '#7FAAFF',
      '--color-info-line': 'rgba(127, 170, 255, 0.3)',
      // What you press or picked
      '--color-primary': '#1F5CE6',
      '--color-primary-foreground': '#FFFFFF',
      '--color-primary-hover': '#2C67EF',
      '--color-primary-edge': '#0B2E80',
      '--color-ring': 'rgba(120, 163, 255, 0.7)',
      '--color-picked': 'rgba(90, 145, 255, 0.1)',
      '--color-picked-edge': 'rgba(127, 170, 255, 0.6)',
      // The state line on a plate, and the soft blurred shadows above and below it
      '--color-plate-edge': 'rgba(0, 0, 0, 0.3)',
      '--color-plate-shadow': 'rgba(0, 0, 0, 0.5)',
      '--color-lift-shadow': 'rgba(0, 0, 0, 0.5)',
      '--color-frame-shadow': 'rgba(90, 145, 255, 0.075)',
      '--color-cell-off': 'rgba(127, 170, 255, 0.1)',
      '--color-hatch': 'rgba(127, 170, 255, 0.22)',
      '--color-graph': 'rgba(90, 145, 255, 0.075)',
      // Scroll bars
      '--color-scrollbar': '#1E2532',
      '--color-scrollbar-hover': '#2B3449',
      // Charts, and the flow drawings in an answer
      '--color-chart-1': '#7FAAFF',
      '--color-chart-2': '#FFA567',
      '--color-chart-3': '#7FD1C7',
      '--color-chart-4': '#B9A7FF',
      '--color-chart-5': '#FF5A5A',
      '--color-green': '#7CC99A',
      '--color-purple': '#B9A7FF',
      // Code blocks are dark in every theme; the editor follows the theme
      '--code-ground': '#070A10',
      '--code-line': '#1B2331',
      '--code-ink': '#D3CEC3',
      '--code-muted': '#8790A2',
      '--code-added': '#8FD0A6',
      '--code-removed': '#F09A94',
      '--code-added-ground': 'rgba(134, 239, 172, 0.08)',
      '--code-removed-ground': 'rgba(255, 90, 90, 0.08)',
      '--editor-ground': '#070A10',
      '--editor-line': '#1B2331',
      '--editor-ink': '#D3CEC3',
      '--editor-heading': '#F5F8FE',
      '--editor-muted': '#8790A2',
      '--editor-mark': '#7FAAFF',
      '--editor-name': '#A8C6FF',
      '--editor-code': '#8FD0A6',
      '--editor-error': '#FF8A84',
      '--editor-cursor': '#4B83FF',
      '--editor-selection': 'rgba(90, 145, 255, 0.35)',
      '--editor-changed': 'rgba(110, 205, 145, 0.17)',
    },
  },
  'nerve-light': {
    name: 'nerve-light',
    label: 'Daylight',
    scheme: 'light',
    world: 'night-light',
    colors: {
      // The sheet and what lies on it
      '--color-background': '#F2F4F8',
      // The top bar, the heads of columns and the status bar, and the rule under them
      '--color-bar': '#E6EAF1',
      '--color-bar-line': '#D2D8E2',
      '--color-card': '#FBFCFE',
      '--color-plate': '#FFFFFF',
      '--color-plate-line': '#D3DAE4',
      '--color-plate-rest': '#F7F9FC',
      '--color-popover': '#FFFFFF',
      '--color-sheet': 'rgba(255, 255, 255, 0.65)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.35)',
      '--color-hover': 'rgba(86, 104, 140, 0.08)',
      // Words
      '--color-foreground': '#2B3243',
      '--color-heading': '#0B111C',
      '--color-muted-foreground': '#59636F',
      // Lines
      '--color-border': '#DAE0E9',
      '--color-input': '#7C8698',
      '--color-edge': '#B3BDCC',
      '--color-edge-soft': 'rgba(172, 184, 204, 0.55)',
      '--color-pane-off': '#FFFFFF',
      '--color-pane-edge': '#BFC8D6',
      // The three states: lamps, and words about them
      '--color-live': '#1A56D2',
      '--color-live-text': '#1A56D2',
      '--color-operator': '#FF9F55',
      '--color-operator-text': '#A04A0E',
      // The field while you write in it, and the words on Send
      '--color-written': '#E9EEF8',
      '--color-send-ink': '#131722',
      '--color-red': '#C8322F',
      '--color-red-text': '#BE2C2A',
      '--color-red-edge': '#96231F',
      '--color-info': '#1A56D2',
      '--color-info-line': 'rgba(26, 86, 210, 0.22)',
      // What you press or picked
      '--color-primary': '#1A56D2',
      '--color-primary-foreground': '#FFFFFF',
      '--color-primary-hover': '#1245AD',
      '--color-primary-edge': '#0C347F',
      '--color-ring': 'rgba(26, 86, 210, 0.5)',
      '--color-picked': 'rgba(26, 86, 210, 0.06)',
      '--color-picked-edge': 'rgba(26, 86, 210, 0.5)',
      // The state line on a plate, and the soft blurred shadows above and below it
      '--color-plate-edge': 'rgba(86, 104, 140, 0.14)',
      '--color-plate-shadow': 'rgba(19, 23, 34, 0.08)',
      '--color-lift-shadow': 'rgba(19, 23, 34, 0.14)',
      '--color-frame-shadow': 'rgba(26, 86, 210, 0.05)',
      '--color-cell-off': 'rgba(26, 86, 210, 0.09)',
      '--color-hatch': 'rgba(26, 86, 210, 0.2)',
      '--color-graph': 'rgba(26, 86, 210, 0.055)',
      // Scroll bars
      '--color-scrollbar': '#CBD3DF',
      '--color-scrollbar-hover': '#A9B3C3',
      // Charts, and the flow drawings in an answer
      '--color-chart-1': '#1A56D2',
      '--color-chart-2': '#E07A2E',
      '--color-chart-3': '#13857C',
      '--color-chart-4': '#6B4FD8',
      '--color-chart-5': '#C8322F',
      '--color-green': '#2F7D4F',
      '--color-purple': '#6B4FD8',
      // Code blocks are dark in every theme; the editor follows the theme
      '--code-ground': '#151A26',
      '--code-line': '#272F40',
      '--code-ink': '#CDD4E1',
      '--code-muted': '#8892A6',
      '--code-added': '#93CDA6',
      '--code-removed': '#E8989A',
      '--code-added-ground': 'rgba(134, 239, 172, 0.08)',
      '--code-removed-ground': 'rgba(255, 90, 90, 0.08)',
      '--editor-ground': '#FFFFFF',
      '--editor-line': '#DAE0E9',
      '--editor-ink': '#2B3243',
      '--editor-heading': '#0B111C',
      '--editor-muted': '#616B7D',
      '--editor-mark': '#1A56D2',
      '--editor-name': '#1A56D2',
      '--editor-code': '#1D6B3A',
      '--editor-error': '#BE2C2A',
      '--editor-cursor': '#1A56D2',
      '--editor-selection': 'rgba(26, 86, 210, 0.18)',
      '--editor-changed': 'rgba(29, 107, 58, 0.13)',
    },
  },
  'workbench-night': {
    name: 'workbench-night',
    label: 'Workbench Night',
    scheme: 'dark',
    world: 'workbench',
    colors: {
      // The sheet and what lies on it
      '--color-background': '#111318',
      // The top bar, the heads of columns and the status bar, and the rule under them
      '--color-bar': '#1C2027',
      '--color-bar-line': '#2E343F',
      '--color-card': '#161A21',
      '--color-plate': '#1B2027',
      '--color-plate-line': '#2E3541',
      '--color-plate-rest': '#14171D',
      '--color-popover': '#222731',
      '--color-sheet': 'rgba(255, 255, 255, 0.035)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.02)',
      '--color-hover': 'rgba(255, 255, 255, 0.07)',
      // Words
      '--color-foreground': '#C4C9D2',
      '--color-heading': '#F2F3F5',
      '--color-muted-foreground': '#8F96A3',
      // Lines
      '--color-border': '#292E38',
      '--color-input': '#6D7380',
      '--color-edge': '#4A505C',
      '--color-edge-soft': 'rgba(150, 158, 172, 0.35)',
      '--color-pane-off': '#161A21',
      '--color-pane-edge': '#383E4A',
      // The three states: lamps, and words about them
      '--color-live': '#3462F2',
      '--color-live-text': '#8EA9FF',
      '--color-operator': '#FFA567',
      '--color-operator-text': '#FFA567',
      // The field while you write in it, and the words on Send
      '--color-written': '#2F3542',
      '--color-send-ink': '#111318',
      '--color-red': '#FF5A5A',
      '--color-red-text': '#FF7A75',
      '--color-red-edge': '#A93636',
      '--color-info': '#8EA9FF',
      '--color-info-line': 'rgba(142, 169, 255, 0.3)',
      // What you press or picked
      '--color-primary': '#1D4FE3',
      '--color-primary-foreground': '#FFFFFF',
      '--color-primary-hover': '#3462F2',
      '--color-primary-edge': '#0A2A85',
      '--color-ring': 'rgba(122, 156, 255, 0.7)',
      '--color-picked': 'rgba(110, 150, 255, 0.08)',
      '--color-picked-edge': 'rgba(142, 169, 255, 0.6)',
      // The state line on a plate, and the soft blurred shadows above and below it
      '--color-plate-edge': 'rgba(0, 0, 0, 0.26)',
      '--color-plate-shadow': 'rgba(0, 0, 0, 0.4)',
      '--color-lift-shadow': 'rgba(0, 0, 0, 0.42)',
      '--color-frame-shadow': 'rgba(110, 150, 255, 0.06)',
      '--color-cell-off': 'rgba(142, 169, 255, 0.09)',
      '--color-hatch': 'rgba(142, 169, 255, 0.22)',
      '--color-graph': 'rgba(110, 150, 255, 0.07)',
      // Scroll bars
      '--color-scrollbar': '#292E38',
      '--color-scrollbar-hover': '#4A505C',
      // Charts, and the flow drawings in an answer
      '--color-chart-1': '#8EA9FF',
      '--color-chart-2': '#FFA567',
      '--color-chart-3': '#9FC9A8',
      '--color-chart-4': '#B9A7FF',
      '--color-chart-5': '#FF5A5A',
      '--color-green': '#9FC9A8',
      '--color-purple': '#B9A7FF',
      // Code blocks are dark in every theme; the editor follows the theme
      '--code-ground': '#0B0D11',
      '--code-line': '#262A33',
      '--code-ink': '#C9CED8',
      '--code-muted': '#8A919E',
      '--code-added': '#9FC9A8',
      '--code-removed': '#E5938E',
      '--code-added-ground': 'rgba(134, 239, 172, 0.08)',
      '--code-removed-ground': 'rgba(255, 90, 90, 0.08)',
      '--editor-ground': '#0B0D11',
      '--editor-line': '#262A33',
      '--editor-ink': '#C9CED8',
      '--editor-heading': '#FFFFFF',
      '--editor-muted': '#8A919E',
      '--editor-mark': '#7F9CF5',
      '--editor-name': '#A9C2FF',
      '--editor-code': '#9FC9A8',
      '--editor-error': '#FF8A84',
      '--editor-cursor': '#4B76FF',
      '--editor-selection': 'rgba(110, 150, 255, 0.35)',
      '--editor-changed': 'rgba(120, 200, 140, 0.17)',
    },
  },
  'workbench-paper': {
    name: 'workbench-paper',
    label: 'Workbench Paper',
    scheme: 'light',
    world: 'workbench',
    colors: {
      // The sheet and what lies on it
      '--color-background': '#F4F4F3',
      // The top bar, the heads of columns and the status bar, and the rule under them
      '--color-bar': '#EBECEE',
      '--color-bar-line': '#D3D6DC',
      '--color-card': '#FBFBFA',
      '--color-plate': '#FFFFFF',
      '--color-plate-line': '#D5D8DE',
      '--color-plate-rest': '#F8F8F7',
      '--color-popover': '#FFFFFF',
      '--color-sheet': 'rgba(255, 255, 255, 0.6)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.3)',
      '--color-hover': 'rgba(111, 123, 144, 0.08)',
      // Words
      '--color-foreground': '#3A3E46',
      '--color-heading': '#101318',
      '--color-muted-foreground': '#5C636F',
      // Lines
      '--color-border': '#DEE0E4',
      '--color-input': '#808690',
      '--color-edge': '#BDC1C9',
      '--color-edge-soft': 'rgba(189, 193, 201, 0.5)',
      '--color-pane-off': '#FFFFFF',
      '--color-pane-edge': '#CDD1D7',
      // The three states: lamps, and words about them
      '--color-live': '#1348DC',
      '--color-live-text': '#1348DC',
      '--color-operator': '#FF9F55',
      '--color-operator-text': '#A04A0E',
      // The field while you write in it, and the words on Send
      '--color-written': '#E9EBF1',
      '--color-send-ink': '#1B1E24',
      '--color-red': '#BF3C27',
      '--color-red-text': '#BF3C27',
      '--color-red-edge': '#8F2A19',
      '--color-info': '#1348DC',
      '--color-info-line': 'rgba(19, 72, 220, 0.2)',
      // What you press or picked
      '--color-primary': '#1348DC',
      '--color-primary-foreground': '#FFFFFF',
      '--color-primary-hover': '#0640AC',
      '--color-primary-edge': '#053794',
      '--color-ring': 'rgba(9, 78, 206, 0.5)',
      '--color-picked': 'rgba(19, 72, 220, 0.05)',
      '--color-picked-edge': 'rgba(19, 72, 220, 0.5)',
      // The state line on a plate, and the soft blurred shadows above and below it
      '--color-plate-edge': 'rgba(111, 123, 144, 0.14)',
      '--color-plate-shadow': 'rgba(27, 30, 36, 0.08)',
      '--color-lift-shadow': 'rgba(27, 30, 36, 0.14)',
      '--color-frame-shadow': 'rgba(7, 77, 207, 0.04)',
      '--color-cell-off': 'rgba(19, 72, 220, 0.08)',
      '--color-hatch': 'rgba(19, 72, 220, 0.2)',
      '--color-graph': 'rgba(19, 72, 220, 0.05)',
      // Scroll bars
      '--color-scrollbar': '#CBCFD4',
      '--color-scrollbar-hover': '#A7ACB4',
      // Charts, and the flow drawings in an answer
      '--color-chart-1': '#1348DC',
      '--color-chart-2': '#E07A2E',
      '--color-chart-3': '#13857C',
      '--color-chart-4': '#6B4FD8',
      '--color-chart-5': '#BF3C27',
      '--color-green': '#2F7D4F',
      '--color-purple': '#6B4FD8',
      // Code blocks are dark in every theme; the editor follows the theme
      '--code-ground': '#1B1E24',
      '--code-line': '#2C3039',
      '--code-ink': '#C9CED8',
      '--code-muted': '#8A919E',
      '--code-added': '#9FC9A8',
      '--code-removed': '#E5938E',
      '--code-added-ground': 'rgba(134, 239, 172, 0.08)',
      '--code-removed-ground': 'rgba(255, 90, 90, 0.08)',
      '--editor-ground': '#FFFFFF',
      '--editor-line': '#DEE0E4',
      '--editor-ink': '#3A3E46',
      '--editor-heading': '#101318',
      '--editor-muted': '#6B727E',
      '--editor-mark': '#1348DC',
      '--editor-name': '#1348DC',
      '--editor-code': '#1D6B3A',
      '--editor-error': '#BF3C27',
      '--editor-cursor': '#1348DC',
      '--editor-selection': 'rgba(19, 72, 220, 0.18)',
      '--editor-changed': 'rgba(29, 107, 58, 0.13)',
    },
  },
};

// Keep Workbench's solid controls, code, editor and status lamps. Adapt the
// surfaces and text together: the darkest blue lamp still needs 3:1 on plates.
interface PaletteColors {
  background: string;
  bar: string;
  card: string;
  plate: string;
  popover: string;
  line: string;
  edge: string;
  input: string;
  written: string;
  foreground: string;
  heading: string;
  muted: string;
  blue: string;
  orange: string;
  red: string;
  green: string;
  purple: string;
}

function palette(world: Palette, label: string, scheme: Theme['scheme'], ink: PaletteColors): Theme {
  const highlight = scheme === 'dark' ? 'workbench-night' : 'workbench-paper';
  return {
    name: `palette-${world}`,
    label,
    scheme,
    world,
    highlight,
    colors: {
      ...baseThemes[highlight].colors,
      '--color-background': ink.background,
      '--color-bar': ink.bar,
      '--color-bar-line': ink.line,
      '--color-card': ink.card,
      '--color-plate': ink.plate,
      '--color-plate-line': ink.line,
      '--color-plate-rest': ink.card,
      '--color-popover': ink.popover,
      '--color-border': ink.line,
      '--color-input': ink.input,
      '--color-edge': ink.edge,
      '--color-pane-off': ink.card,
      '--color-pane-edge': ink.line,
      '--color-written': ink.written,
      '--color-scrollbar': ink.line,
      '--color-scrollbar-hover': ink.edge,
      '--color-foreground': ink.foreground,
      '--color-heading': ink.heading,
      '--color-muted-foreground': ink.muted,
      '--color-live-text': ink.blue,
      '--color-info': ink.blue,
      '--color-operator-text': ink.orange,
      '--color-red-text': ink.red,
      '--color-green': ink.green,
      '--color-purple': ink.purple,
      '--color-chart-1': ink.blue,
      '--color-chart-2': ink.orange,
      '--color-chart-3': ink.green,
      '--color-chart-4': ink.purple,
      '--color-chart-5': ink.red,
    },
  };
}

export const themes: Record<ThemeName, Theme> = {
  ...baseThemes,
  'palette-nord': palette('nord', 'Nord', 'dark', {
    background: '#1B202B', bar: '#262B36', card: '#1E2430', plate: '#202531', popover: '#2E3440',
    line: '#3B4252', edge: '#4C566A', input: '#8996AD', written: '#303847',
    foreground: '#D8DEE9', heading: '#ECEFF4', muted: '#ACB9CF',
    blue: '#97C5EC', orange: '#FFB480', red: '#FF9699', green: '#A3BE8C', purple: '#B48EAD',
  }),
  'palette-dracula': palette('dracula', 'Dracula', 'dark', {
    background: '#191923', bar: '#242432', card: '#1E1E2A', plate: '#222230', popover: '#282A36',
    line: '#44475A', edge: '#626688', input: '#918DBB', written: '#322F45',
    foreground: '#E6E2FA', heading: '#F8F8F2', muted: '#B9B2D6',
    blue: '#9CBFFF', orange: '#FFB86C', red: '#FF8888', green: '#50FA7B', purple: '#BD93F9',
  }),
  'palette-catppuccin-mocha': palette('catppuccin-mocha', 'Catppuccin Mocha', 'dark', {
    background: '#1E1E2E', bar: '#29293A', card: '#202032', plate: '#222235', popover: '#313244',
    line: '#39394F', edge: '#585B70', input: '#9399B2', written: '#313244',
    foreground: '#CDD6F4', heading: '#F5E0DC', muted: '#BAC2DE',
    blue: '#89B4FA', orange: '#FAB387', red: '#F38BA8', green: '#A6E3A1', purple: '#CBA6F7',
  }),
  'palette-tokyo-night': palette('tokyo-night', 'Tokyo Night', 'dark', {
    background: '#1A1B26', bar: '#242637', card: '#1C1F2E', plate: '#1F2335', popover: '#292E42',
    line: '#343B58', edge: '#545C7E', input: '#828EB7', written: '#292E42',
    foreground: '#C0CAF5', heading: '#E0E7FF', muted: '#A9B1D6',
    blue: '#85ADFF', orange: '#FF9E64', red: '#FF869C', green: '#9ECE6A', purple: '#BB9AF7',
  }),
  'palette-github-light': palette('github-light', 'GitHub Light', 'light', {
    background: '#F6F8FA', bar: '#E9EDF2', card: '#FFFFFF', plate: '#FFFFFF', popover: '#FFFFFF',
    line: '#D1D9E0', edge: '#AFB8C1', input: '#768390', written: '#EFF4FA',
    foreground: '#24292F', heading: '#1F2328', muted: '#57606A',
    blue: '#0550AE', orange: '#953800', red: '#B62324', green: '#116329', purple: '#6639BA',
  }),
  'palette-solarized-light': palette('solarized-light', 'Solarized Light', 'light', {
    background: '#FDF6E3', bar: '#EEE8D5', card: '#FFF9EC', plate: '#FFFCF3', popover: '#FFFCF3',
    line: '#DFD7BD', edge: '#B7B39F', input: '#728083', written: '#EEE8D5',
    foreground: '#254851', heading: '#002B36', muted: '#50656B',
    blue: '#155D99', orange: '#943E10', red: '#AE292D', green: '#586E00', purple: '#575BA6',
  }),
};

/** All available theme names as a typed array. */
export const themeNames = Object.keys(themes) as ThemeName[];
