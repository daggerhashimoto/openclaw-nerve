// Theme definitions for Nerve UI
//
// Every theme keeps one meaning for colour, never decoration:
//   live      blue: an agent works on it
//   operator  orange: it waits for the operator
//   red       it failed
// Everything finished or at rest is grey. Solid blue with white letters (primary, or live for
// what is picked) is a thing you press; a tint with blue letters, or a lamp, is work under way.
//
// The four themes share one layout, one set of faces and one set of measures. Only the values
// below differ. DESIGN.md says what each role is for; themes.contrast.test.ts holds the words to
// 4.8:1 on the ground and on cards.
//
// Workbench Night is the default since 2026-11-15. The 14 community themes, and
// the Classic skin that carried them after the redesign, were retired on
// 2026-11-02; stored values from either era resolve in resolveThemeName().

export type ThemeName = 'nerve-dark' | 'nerve-light' | 'workbench-night' | 'workbench-paper';

/** The palette family of a theme; set as data-world on the document root. It carries no layout. */
export type ThemeWorld = 'night-light' | 'workbench';

export interface Theme {
  name: ThemeName;
  label: string;
  /** Value for the root color-scheme and data-theme attribute. */
  scheme: 'dark' | 'light';
  world: ThemeWorld;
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

export const themes: Record<ThemeName, Theme> = {
  'nerve-dark': {
    name: 'nerve-dark',
    label: 'Night',
    scheme: 'dark',
    world: 'night-light',
    colors: {
      // The sheet and what lies on it
      '--color-background': '#06080E',
      '--color-card': '#0D121C',
      '--color-plate': '#121926',
      '--color-plate-line': '#2A3448',
      '--color-plate-rest': '#0A0E16',
      '--color-popover': '#1B2334',
      '--color-raised': '#1A2232',
      '--color-sheet': 'rgba(200, 214, 255, 0.045)',
      '--color-sheet-soft': 'rgba(200, 214, 255, 0.025)',
      '--color-hover': 'rgba(200, 214, 255, 0.08)',
      // Words
      '--color-foreground': '#CFCABF',
      '--color-heading': '#F7F1E6',
      '--color-muted-foreground': '#8C94A6',
      '--color-card-foreground': '#CFCABF',
      '--color-popover-foreground': '#CFCABF',
      // Lines
      '--color-border': '#1E2636',
      '--color-input': '#677287',
      '--color-edge': '#414C62',
      '--color-edge-soft': 'rgba(140, 154, 184, 0.35)',
      '--color-pane-off': '#0D121C',
      '--color-pane-edge': '#303B50',
      // The three states: lamps, and words about them
      '--color-live': '#2C67EF',
      '--color-live-text': '#7FAAFF',
      '--color-operator': '#FFA567',
      '--color-operator-text': '#FFA567',
      '--color-operator-foreground': '#06080E',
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
      // Printed: the light in a top edge, pressed lower edges, hard shadows, paper
      '--color-plate-glint': 'rgba(214, 226, 255, 0.055)',
      '--color-plate-edge': 'rgba(0, 0, 0, 0.4)',
      '--color-plate-shadow': 'rgba(0, 0, 0, 0.55)',
      '--color-lift-shadow': 'rgba(0, 0, 0, 0.55)',
      '--color-control-edge': 'rgba(0, 0, 0, 0.34)',
      '--color-frame-shadow': 'rgba(90, 145, 255, 0.075)',
      '--color-cell-off': 'rgba(127, 170, 255, 0.1)',
      '--color-hatch': 'rgba(127, 170, 255, 0.22)',
      '--color-graph': 'rgba(90, 145, 255, 0.075)',
      '--color-wash': 'rgba(44, 103, 239, 0.13)',
      // Older roles, in use until the last old screen is rebuilt
      '--color-secondary': '#131927',
      '--color-secondary-foreground': '#CFCABF',
      '--color-muted': '#131927',
      '--color-accent': '#182030',
      '--color-accent-foreground': '#CFCABF',
      '--color-destructive': '#FF5A5A',
      '--color-destructive-foreground': '#06080E',
      '--color-green': '#7CC99A',
      '--color-orange': '#FFA567',
      '--color-purple': '#B9A7FF',
      '--color-message-user': '#121926',
      '--color-scrollbar': '#1D2433',
      '--color-scrollbar-hover': '#2B3449',
      // Charts
      '--color-chart-1': '#7FAAFF',
      '--color-chart-2': '#FFA567',
      '--color-chart-3': '#7FD1C7',
      '--color-chart-4': '#B9A7FF',
      '--color-chart-5': '#FF5A5A',
      // Code blocks are dark in every theme; the editor follows the theme
      '--code-ground': '#030509',
      '--code-line': '#1A2130',
      '--code-ink': '#D3CEC3',
      '--code-muted': '#8790A2',
      '--code-added': '#8FD0A6',
      '--code-removed': '#F09A94',
      '--code-added-ground': 'rgba(134, 239, 172, 0.08)',
      '--code-removed-ground': 'rgba(255, 90, 90, 0.08)',
      '--editor-ground': '#030509',
      '--editor-line': '#1A2130',
      '--editor-ink': '#D3CEC3',
      '--editor-heading': '#FFFBF2',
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
      '--color-background': '#F3F5F9',
      '--color-card': '#FBFCFE',
      '--color-plate': '#FFFFFF',
      '--color-plate-line': '#C9D1DE',
      '--color-plate-rest': '#F8FAFD',
      '--color-popover': '#FFFFFF',
      '--color-raised': '#E7ECF4',
      '--color-sheet': 'rgba(255, 255, 255, 0.65)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.35)',
      '--color-hover': 'rgba(86, 104, 140, 0.08)',
      // Words
      '--color-foreground': '#2B3243',
      '--color-heading': '#05070D',
      '--color-muted-foreground': '#566072',
      '--color-card-foreground': '#2B3243',
      '--color-popover-foreground': '#2B3243',
      // Lines
      '--color-border': '#D5DCE7',
      '--color-input': '#7C8698',
      '--color-edge': '#B3BDCC',
      '--color-edge-soft': 'rgba(172, 184, 204, 0.55)',
      '--color-pane-off': '#FFFFFF',
      '--color-pane-edge': '#BCC6D5',
      // The three states: lamps, and words about them
      '--color-live': '#1A56D2',
      '--color-live-text': '#1A56D2',
      '--color-operator': '#FF9F55',
      '--color-operator-text': '#A04A0E',
      '--color-operator-foreground': '#131722',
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
      // Printed: the light in a top edge, pressed lower edges, hard shadows, paper
      '--color-plate-glint': '#FFFFFF',
      '--color-plate-edge': 'rgba(86, 104, 140, 0.16)',
      '--color-plate-shadow': 'rgba(19, 23, 34, 0.07)',
      '--color-lift-shadow': 'rgba(26, 70, 170, 0.1)',
      '--color-control-edge': 'rgba(86, 104, 140, 0.11)',
      '--color-frame-shadow': 'rgba(26, 86, 210, 0.05)',
      '--color-cell-off': 'rgba(26, 86, 210, 0.09)',
      '--color-hatch': 'rgba(26, 86, 210, 0.2)',
      '--color-graph': 'rgba(26, 86, 210, 0.055)',
      '--color-wash': 'rgba(205, 224, 255, 0.5)',
      // Older roles, in use until the last old screen is rebuilt
      '--color-secondary': '#EAEEF4',
      '--color-secondary-foreground': '#2B3243',
      '--color-muted': '#EAEEF4',
      '--color-accent': '#E4E9F1',
      '--color-accent-foreground': '#2B3243',
      '--color-destructive': '#C8322F',
      '--color-destructive-foreground': '#FFFFFF',
      '--color-green': '#2F7D4F',
      '--color-orange': '#B4520F',
      '--color-purple': '#6B4FD8',
      '--color-message-user': '#FFFFFF',
      '--color-scrollbar': '#CBD3DF',
      '--color-scrollbar-hover': '#A9B3C3',
      // Charts
      '--color-chart-1': '#1A56D2',
      '--color-chart-2': '#E07A2E',
      '--color-chart-3': '#13857C',
      '--color-chart-4': '#6B4FD8',
      '--color-chart-5': '#C8322F',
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
      '--editor-line': '#D5DCE7',
      '--editor-ink': '#2B3243',
      '--editor-heading': '#05070D',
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
      '--color-card': '#171A20',
      '--color-plate': '#1C2028',
      '--color-plate-line': '#343A46',
      '--color-plate-rest': '#15181E',
      '--color-popover': '#232833',
      '--color-raised': '#272A30',
      '--color-sheet': 'rgba(255, 255, 255, 0.035)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.02)',
      '--color-hover': 'rgba(255, 255, 255, 0.07)',
      // Words
      '--color-foreground': '#C3C8D1',
      '--color-heading': '#F1F2F4',
      '--color-muted-foreground': '#8F96A3',
      '--color-card-foreground': '#C3C8D1',
      '--color-popover-foreground': '#C3C8D1',
      // Lines
      '--color-border': '#2A2F38',
      '--color-input': '#6D7380',
      '--color-edge': '#4A505C',
      '--color-edge-soft': 'rgba(150, 158, 172, 0.35)',
      '--color-pane-off': '#171A20',
      '--color-pane-edge': '#3A404B',
      // The three states: lamps, and words about them
      '--color-live': '#3462F2',
      '--color-live-text': '#8EA9FF',
      '--color-operator': '#FFA567',
      '--color-operator-text': '#FFA567',
      '--color-operator-foreground': '#111318',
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
      // Printed: the light in a top edge, pressed lower edges, hard shadows, paper
      '--color-plate-glint': 'rgba(255, 255, 255, 0.05)',
      '--color-plate-edge': 'rgba(0, 0, 0, 0.34)',
      '--color-plate-shadow': 'rgba(0, 0, 0, 0.42)',
      '--color-lift-shadow': 'rgba(0, 0, 0, 0.42)',
      '--color-control-edge': 'rgba(0, 0, 0, 0.25)',
      '--color-frame-shadow': 'rgba(110, 150, 255, 0.06)',
      '--color-cell-off': 'rgba(142, 169, 255, 0.09)',
      '--color-hatch': 'rgba(142, 169, 255, 0.22)',
      '--color-graph': 'rgba(110, 150, 255, 0.07)',
      '--color-wash': 'rgba(40, 80, 220, 0.1)',
      // Older roles, in use until the last old screen is rebuilt
      '--color-secondary': '#272A30',
      '--color-secondary-foreground': '#C3C8D1',
      '--color-muted': '#1F2228',
      '--color-accent': '#272A30',
      '--color-accent-foreground': '#C3C8D1',
      '--color-destructive': '#FF5A5A',
      '--color-destructive-foreground': '#111318',
      '--color-green': '#9FC9A8',
      '--color-orange': '#FFA567',
      '--color-purple': '#B9A7FF',
      '--color-message-user': '#1C2028',
      '--color-scrollbar': '#2A2F38',
      '--color-scrollbar-hover': '#4A505C',
      // Charts
      '--color-chart-1': '#8EA9FF',
      '--color-chart-2': '#FFA567',
      '--color-chart-3': '#9FC9A8',
      '--color-chart-4': '#B9A7FF',
      '--color-chart-5': '#FF5A5A',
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
      '--color-background': '#F4F4F2',
      '--color-card': '#FBFBFA',
      '--color-plate': '#FFFFFF',
      '--color-plate-line': '#CFD3DA',
      '--color-plate-rest': '#F9F9F8',
      '--color-popover': '#FFFFFF',
      '--color-raised': '#E9EAEA',
      '--color-sheet': 'rgba(255, 255, 255, 0.6)',
      '--color-sheet-soft': 'rgba(255, 255, 255, 0.3)',
      '--color-hover': 'rgba(111, 123, 144, 0.08)',
      // Words
      '--color-foreground': '#393D45',
      '--color-heading': '#000000',
      '--color-muted-foreground': '#5C636F',
      '--color-card-foreground': '#393D45',
      '--color-popover-foreground': '#393D45',
      // Lines
      '--color-border': '#DADDE2',
      '--color-input': '#808690',
      '--color-edge': '#BDC1C9',
      '--color-edge-soft': 'rgba(189, 193, 201, 0.5)',
      '--color-pane-off': '#FFFFFF',
      '--color-pane-edge': '#CBCFD4',
      // The three states: lamps, and words about them
      '--color-live': '#1348DC',
      '--color-live-text': '#1348DC',
      '--color-operator': '#FF9F55',
      '--color-operator-text': '#A04A0E',
      '--color-operator-foreground': '#1B1E24',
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
      // Printed: the light in a top edge, pressed lower edges, hard shadows, paper
      '--color-plate-glint': '#FFFFFF',
      '--color-plate-edge': 'rgba(111, 123, 144, 0.16)',
      '--color-plate-shadow': 'rgba(27, 30, 36, 0.07)',
      '--color-lift-shadow': 'rgba(7, 57, 170, 0.1)',
      '--color-control-edge': 'rgba(111, 123, 144, 0.1)',
      '--color-frame-shadow': 'rgba(7, 77, 207, 0.04)',
      '--color-cell-off': 'rgba(19, 72, 220, 0.08)',
      '--color-hatch': 'rgba(19, 72, 220, 0.2)',
      '--color-graph': 'rgba(19, 72, 220, 0.05)',
      '--color-wash': 'rgba(219, 234, 254, 0.4)',
      // Older roles, in use until the last old screen is rebuilt
      '--color-secondary': '#E9EAEA',
      '--color-secondary-foreground': '#393D45',
      '--color-muted': '#E9EAEA',
      '--color-accent': '#E9EAEA',
      '--color-accent-foreground': '#393D45',
      '--color-destructive': '#BF3C27',
      '--color-destructive-foreground': '#FFFFFF',
      '--color-green': '#2F7D4F',
      '--color-orange': '#B4520F',
      '--color-purple': '#6B4FD8',
      '--color-message-user': '#FFFFFF',
      '--color-scrollbar': '#CBCFD4',
      '--color-scrollbar-hover': '#A7ACB4',
      // Charts
      '--color-chart-1': '#1348DC',
      '--color-chart-2': '#E07A2E',
      '--color-chart-3': '#13857C',
      '--color-chart-4': '#6B4FD8',
      '--color-chart-5': '#BF3C27',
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
      '--editor-line': '#DADDE2',
      '--editor-ink': '#393D45',
      '--editor-heading': '#000000',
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

/** All available theme names as a typed array. */
export const themeNames = Object.keys(themes) as ThemeName[];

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
  bar.content = theme.colors['--color-background'];

  // Apply highlight.js theme (vendored locally to avoid CDN dependency)
  const existingLink = document.getElementById('hljs-theme') as HTMLLinkElement | null;
  const hljsHref = `/hljs/${theme.name}.min.css`;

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
