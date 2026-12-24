import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { themeNames, themes } from '../lib/themes';

const projectRoot = resolve(__dirname, '../..');
const publicDir = resolve(projectRoot, 'public');

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface WebManifest {
  id?: string;
  name: string;
  short_name: string;
  description?: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
}

const manifest = JSON.parse(
  readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
) as WebManifest;

/** Width/height from the PNG IHDR chunk (bytes 16..24). */
function pngSize(path: string): { width: number; height: number } {
  const bytes = readFileSync(path);
  expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('web app manifest', () => {
  it('keeps the installable identity fields', () => {
    expect(manifest.id).toBe('/');
    expect(manifest.name).toBe('Nerve');
    expect(manifest.short_name).toBe('Nerve');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
  });

  it('matches the boot ground colour', () => {
    expect(manifest.theme_color).toBe('#111318');
    expect(manifest.background_color).toBe('#111318');
  });

  it('ships 192px, 512px and maskable icons that exist at the declared size', () => {
    const sizes = manifest.icons.map((icon) => icon.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);

    for (const icon of manifest.icons) {
      const file = resolve(publicDir, icon.src.replace(/^\//, ''));
      expect(existsSync(file), icon.src).toBe(true);
      const [width, height] = icon.sizes.split('x').map(Number);
      expect(pngSize(file), icon.src).toEqual({ width, height });
    }
  });
});

describe('install surface in index.html', () => {
  const html = readFileSync(resolve(projectRoot, 'index.html'), 'utf8');

  it('links the manifest and the iOS icons', () => {
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('name="apple-mobile-web-app-capable"');
  });

  it('keeps a theme colour for the browser and installed app bar', () => {
    expect(html).toMatch(/<meta name="theme-color" content="#111318">/);
  });

  it('opts into safe-area insets and keyboard-resizing layout', () => {
    // Read the viewport meta tag itself: the HTML comment above it names the same keys.
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const viewport = doc.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
    const keys = viewport.split(',').map((part) => part.trim());
    expect(keys).toContain('viewport-fit=cover');
    expect(keys).toContain('interactive-widget=resizes-content');
  });

  it('does not pre-register a service worker inline (registration is prod-only JS)', () => {
    expect(html).not.toContain("serviceWorker.register");
    expect(html).not.toContain('navigator.serviceWorker');
  });
});

describe('offline fallback', () => {
  const html = readFileSync(resolve(publicDir, 'offline.html'), 'utf8');

  it('shows a neutral connection error with an in-place retry', () => {
    expect(html).toContain('Can’t reach Nerve');
    expect(html).toContain('href=""');
    expect(html).toContain('Try again');
    expect(html).not.toContain('id="root"');
    expect(html).not.toContain('chat history');
  });

  it('takes the stored theme before it paints', () => {
    expect(html.indexOf('/theme-boot.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/theme-boot.js')).toBeLessThan(html.indexOf('<style>'));
  });

  it.each(themeNames)('repeats the values of %s as the theme has them', (name) => {
    const { scheme, world, colors } = themes[name];
    const start = html.indexOf(`:root[data-theme='${scheme}'][data-world='${world}'] {`);
    expect(start).toBeGreaterThan(-1);
    const block = html.slice(start, html.indexOf('}', start));
    expect(block).toContain(`color-scheme: ${scheme};`);
    const values = [...block.matchAll(/--([\w-]+): ([^;]+);/g)];
    expect(values.map(([, key]) => key)).toContain('background');
    for (const [, key, value] of values) {
      expect(value).toBe(colors[`--color-${key}` as keyof typeof colors]);
    }
  });
});
