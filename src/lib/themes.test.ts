import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_DEFAULT_MIGRATION,
  THEME_DEFAULT_MIGRATION_KEY,
  THEME_STORAGE_KEY,
  applyTheme,
  loadStoredTheme,
  resolveThemeName,
  themeNames,
  themes,
} from './themes';

const LEGACY_DARK_NAMES = [
  'midnight',
  'phosphor',
  'dracula',
  'nord',
  'solarized-dark',
  'catppuccin-mocha',
  'tokyo-night',
  'gruvbox-dark',
  'one-dark',
  'monokai',
  'ayu-dark',
  'rose-pine',
  'monochrome',
];

function resetRoot() {
  const root = document.documentElement;
  root.removeAttribute('style');
  delete root.dataset.theme;
  delete root.dataset.world;
  document.getElementById('hljs-theme')?.remove();
  document.querySelectorAll('link[href*="IBM+Plex"]').forEach((link) => link.remove());
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
}

const themeColor = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;

describe('resolveThemeName', () => {
  it.each(LEGACY_DARK_NAMES)('maps the stored legacy theme "%s" to the default, Workbench Night', (saved) => {
    expect(resolveThemeName(saved)).toBe('workbench-night');
  });

  it.each(LEGACY_DARK_NAMES.map((name) => `classic-${name}`))('maps the retired Classic theme "%s" to the default, Workbench Night', (saved) => {
    expect(resolveThemeName(saved)).toBe('workbench-night');
  });

  it('maps the stored light themes, legacy and Classic, to Daylight', () => {
    expect(resolveThemeName('light')).toBe('nerve-light');
    expect(resolveThemeName('classic-light')).toBe('nerve-light');
  });

  it('falls back to the default, Workbench Night, for missing or unknown values', () => {
    expect(resolveThemeName(null)).toBe('workbench-night');
    expect(resolveThemeName(undefined)).toBe('workbench-night');
    expect(resolveThemeName('not-a-theme')).toBe('workbench-night');
  });

  it('keeps the current theme names', () => {
    expect(resolveThemeName('nerve-dark')).toBe('nerve-dark');
    expect(resolveThemeName('nerve-light')).toBe('nerve-light');
    expect(resolveThemeName('workbench-night')).toBe('workbench-night');
    expect(resolveThemeName('workbench-paper')).toBe('workbench-paper');
  });
});

describe('loadStoredTheme', () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    };
  }

  it('starts a fresh install on Workbench Night and records it', () => {
    const storage = memoryStorage();
    expect(loadStoredTheme(storage)).toBe('workbench-night');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('workbench-night');
    expect(storage.data.get(THEME_DEFAULT_MIGRATION_KEY)).toBe(THEME_DEFAULT_MIGRATION);
  });

  it('moves a stored Night to Workbench Night once', () => {
    const storage = memoryStorage({ [THEME_STORAGE_KEY]: 'nerve-dark' });
    expect(loadStoredTheme(storage)).toBe('workbench-night');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('workbench-night');
  });

  it('keeps Night when the operator picks it after the move', () => {
    const storage = memoryStorage({
      [THEME_STORAGE_KEY]: 'nerve-dark',
      [THEME_DEFAULT_MIGRATION_KEY]: THEME_DEFAULT_MIGRATION,
    });
    expect(loadStoredTheme(storage)).toBe('nerve-dark');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('nerve-dark');
  });

  it.each(['nerve-light', 'workbench-paper', 'workbench-night', 'obsidian'])('keeps a stored "%s"', (saved) => {
    const storage = memoryStorage({ [THEME_STORAGE_KEY]: saved });
    expect(loadStoredTheme(storage)).toBe(saved);
  });

  it('falls back to the default when storage cannot be read', () => {
    const storage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(loadStoredTheme(storage)).toBe('workbench-night');
  });
});

describe('themes', () => {
  it('ships Night light, Workbench and Obsidian', () => {
    expect(themeNames).toEqual(['nerve-dark', 'nerve-light', 'workbench-night', 'workbench-paper', 'obsidian']);
    expect(themes.obsidian).toMatchObject({ label: 'Obsidian', scheme: 'dark', world: 'obsidian' });
    expect(themes['nerve-dark']).toMatchObject({ label: 'Night', scheme: 'dark', world: 'night-light' });
    expect(themes['nerve-light']).toMatchObject({ label: 'Daylight', scheme: 'light', world: 'night-light' });
    expect(themes['workbench-night']).toMatchObject({ label: 'Workbench Night', scheme: 'dark', world: 'workbench' });
    expect(themes['workbench-paper']).toMatchObject({ label: 'Workbench Paper', scheme: 'light', world: 'workbench' });
  });

  it('gives every theme the same token set, so switching never leaves stale inline tokens', () => {
    const tokens = Object.keys(themes['nerve-dark'].colors).sort();
    for (const name of themeNames) {
      expect(Object.keys(themes[name].colors).sort()).toEqual(tokens);
    }
  });

  it('keeps the meanings in the Workbench world: cobalt works, cantaloupe is the operator', () => {
    expect(themes['workbench-night'].colors['--color-live']).toBe('#3462F2');
    expect(themes['workbench-paper'].colors['--color-live']).toBe('#1348DC');
    expect(themes['workbench-night'].colors['--color-operator']).toBe(themes['nerve-dark'].colors['--color-operator']);
    expect(themes['workbench-paper'].colors['--color-operator']).toBe(themes['nerve-light'].colors['--color-operator']);
  });
});

describe('applyTheme', () => {
  afterEach(resetRoot);

  it('writes the tokens, the scheme and the code palette for Night', () => {
    applyTheme('nerve-dark');

    const root = document.documentElement;
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(root.style.getPropertyValue('--color-live')).toBe(themes['nerve-dark'].colors['--color-live']);
    expect(root.style.getPropertyValue('--live')).toBe(themes['nerve-dark'].colors['--color-live']);
    expect(document.getElementById('hljs-theme')?.getAttribute('href')).toBe('/hljs/nerve-dark.min.css');
  });

  it('switches to Daylight with a light scheme and the light code palette', () => {
    applyTheme('nerve-dark');
    applyTheme('nerve-light');

    const root = document.documentElement;
    expect(root.dataset.theme).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    expect(root.style.getPropertyValue('--color-background')).toBe(themes['nerve-light'].colors['--color-background']);
    expect(document.getElementById('hljs-theme')?.getAttribute('href')).toBe('/hljs/nerve-light.min.css');
  });

  it('switches to and from Obsidian, including browser chrome and local code colours', () => {
    applyTheme('obsidian');
    expect(document.documentElement.dataset.world).toBe('obsidian');
    expect(themeColor()).toBe('#0B0A0A');
    expect(document.getElementById('hljs-theme')?.getAttribute('href')).toBe('/hljs/obsidian.min.css');
    expect(fs.existsSync(path.resolve('public/hljs/obsidian.min.css'))).toBe(true);
    applyTheme('nerve-light');
    expect(document.documentElement.dataset.world).toBe('night-light');
    expect(themeColor()).toBe(themes['nerve-light'].colors['--color-background']);
  });

  it('marks the root with the theme world', () => {
    applyTheme('nerve-dark');
    expect(document.documentElement.dataset.world).toBe('night-light');

    applyTheme('workbench-night');
    expect(document.documentElement.dataset.world).toBe('workbench');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.getElementById('hljs-theme')?.getAttribute('href')).toBe('/hljs/workbench-night.min.css');

    applyTheme('workbench-paper');
    expect(document.documentElement.dataset.world).toBe('workbench');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.getElementById('hljs-theme')?.getAttribute('href')).toBe('/hljs/workbench-paper.min.css');
  });

  it("colors the browser and installed-app bar with the theme's ground, keeping one tag", () => {
    applyTheme('workbench-night');
    expect(themeColor()).toBe(themes['workbench-night'].colors['--color-background']);

    applyTheme('workbench-paper');
    expect(themeColor()).toBe(themes['workbench-paper'].colors['--color-background']);
    expect(document.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
  });

  it("loads Workbench's Google faces only for a Workbench theme, and once", async () => {
    // The font loader remembers what it loaded for the module's lifetime; start from a fresh one
    vi.resetModules();
    const fresh = await import('./themes');
    const plexLinks = () => document.querySelectorAll('link[href*="IBM+Plex"]').length;
    fresh.applyTheme('nerve-dark');
    fresh.applyTheme('nerve-light');
    expect(plexLinks()).toBe(0);

    fresh.applyTheme('workbench-night');
    fresh.applyTheme('workbench-paper');
    expect(plexLinks()).toBe(1);
  });

  it('never marks the root with a style attribute', () => {
    applyTheme('nerve-dark');

    expect(document.documentElement.dataset.style).toBeUndefined();
  });
});

describe('theme contrast, shadows, hljs, and performance mode', () => {
  function relativeLuminance(hex: string): number {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(a: string, b: string): number {
    const l1 = Math.max(relativeLuminance(a), relativeLuminance(b));
    const l2 = Math.min(relativeLuminance(a), relativeLuminance(b));
    return (l1 + 0.05) / (l2 + 0.05);
  }

  it('keeps hljs-comment contrast >= 4.5:1 in both nerve-dark and nerve-light stylesheets', () => {
    const darkCss = fs.readFileSync(path.join(process.cwd(), 'public/hljs/nerve-dark.min.css'), 'utf8');
    const lightCss = fs.readFileSync(path.join(process.cwd(), 'public/hljs/nerve-light.min.css'), 'utf8');

    const darkBg = darkCss.match(/\.hljs\{[^}]*background:(#[0-9A-Fa-f]{6})/)?.[1];
    const darkComment = darkCss.match(/\.hljs-comment[^{]*\{color:(#[0-9A-Fa-f]{6})/)?.[1];
    const lightBg = lightCss.match(/\.hljs\{[^}]*background:(#[0-9A-Fa-f]{6})/)?.[1];
    const lightComment = lightCss.match(/\.hljs-comment[^{]*\{color:(#[0-9A-Fa-f]{6})/)?.[1];

    expect(darkBg).toBeDefined();
    expect(darkComment).toBeDefined();
    expect(lightBg).toBeDefined();
    expect(lightComment).toBeDefined();
    expect(contrastRatio(darkComment!, darkBg!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightComment!, lightBg!)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps Obsidian labels and controls readable at every elevation', () => {
    const c = (key: string) => themes.obsidian.colors['--color-' + key];
    for (const surface of ['background', 'card', 'plate', 'raised', 'popover', 'message-user']) {
      for (const ink of ['foreground', 'muted-foreground', 'operator-text', 'live-text', 'destructive']) {
        expect(contrastRatio(c(ink), c(surface))).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(c('input'), c(surface))).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps Night and Daylight --color-input border contrast >= 3:1 on their surfaces', () => {
    const night = themes['nerve-dark'].colors;
    const daylight = themes['nerve-light'].colors;

    expect(contrastRatio(night['--color-input'], night['--color-background'])).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(night['--color-input'], night['--color-popover'])).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(daylight['--color-input'], daylight['--color-card'])).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(daylight['--color-input'], daylight['--color-background'])).toBeGreaterThanOrEqual(3);
  });

  it('removes conflicting hljs overrides, softens light shadows, disables grain in performance mode, and enforces 44px touch code actions', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');

    expect(css).not.toMatch(/\.hljs-keyword\s*,/);
    expect(css).toMatch(/html\[data-theme="light"\][^}]*--menu-shadow:/);
    expect(css).toMatch(/html\[data-theme="light"\][^}]*--dialog-shadow:/);
    expect(css).toMatch(/html\[data-world="workbench"\]\[data-performance="on"\]\s+\.nerve-shell::after\s*\{\s*display:\s*none;/);
    expect(css).toMatch(/@media\s*\(hover:\s*none\)[\s\S]*?\.code-block-actions\s+\.code-action-btn\s*\{\s*min-height:\s*44px;\s*min-width:\s*44px;/);
  });

  it('puts the 44px touch rule for code actions after the base rule, which has the same specificity', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');
    const baseRules = [...css.matchAll(/\.code-block-actions\s+\.code-action-btn\s*\{[^}]*min-height:\s*1\.6rem/g)]
      .map((match) => match.index);
    // One @media (hover: none) block holding the 44px rule, not a match that runs on into a later block.
    const touchRule = css.search(
      /@media\s*\(hover:\s*none\)\s*\{(?:(?!@media)[\s\S])*?\.code-block-actions\s+\.code-action-btn\s*\{\s*min-height:\s*44px;\s*min-width:\s*44px;/,
    );

    expect(baseRules.length).toBeGreaterThan(0);
    expect(touchRule).toBeGreaterThanOrEqual(0);
    for (const base of baseRules) expect(touchRule).toBeGreaterThan(base);
  });
});
