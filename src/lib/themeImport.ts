import { luminance, themeGround, themeLabel, type LocalPalette } from './themeLibrary';
import { parseTweakcn } from './tweakcn';

const MAX_BYTES = 1024 * 1024;

/** VS Code allows short hex and optional opacity. Only opaque colors can be surface anchors. */
function color(value: unknown, role: string): string {
  if (typeof value === 'string' && OPAQUE.test(value)) {
    const hex = value.toUpperCase();
    return hex.length < 6 ? '#' + hex.slice(1, 4).replace(/./g, '$&$&') : hex.slice(0, 7);
  }
  throw new Error(`Use an opaque hex color for ${role}.`);
}

const OPAQUE = /^#(?:[a-f\d]{3}f?|[a-f\d]{6}(?:ff)?)$/i;

/** Theme files are JSON with comments and trailing commas. Both go, but never inside a string. */
function parseThemeJson(text: string): unknown {
  const words = '"(?:[^"\\\\]|\\\\.)*"';
  return JSON.parse(text.replace(/^\uFEFF/, '')
    .replace(new RegExp(`(${words})|//[^\\n\\r]*|/\\*[^]*?\\*/`, 'g'), '$1')
    .replace(new RegExp(`(${words})|,(?=\\s*[}\\]])`, 'g'), '$1'));
}

/** Ignore includes, token scopes and all other keys. Nothing in an import is fetched or executed. */
function palette(value: unknown, fallback: string, galleryId?: string): LocalPalette {
  if (!value || typeof value !== 'object' || !('colors' in value) || !value.colors || typeof value.colors !== 'object') {
    throw new Error('Choose a VS Code color theme or a tweakcn registry JSON file.');
  }
  const colors = value.colors as Record<string, unknown>;
  const background = color(colors['editor.background'], 'editor.background');
  const foreground = color(colors['editor.foreground'] ?? colors.foreground, 'editor.foreground');
  // Many themes hide the focus border with a transparent color: the next one stands in
  const accent = color([colors.focusBorder, colors['button.background']]
    .find((one) => typeof one === 'string' && OPAQUE.test(one)) ?? foreground, 'the accent');
  const type = 'type' in value ? value.type : undefined;
  const scheme = type === 'dark' || type === 'light' ? type : luminance(background) > 0.18 ? 'light' : 'dark';
  const label = themeLabel('name' in value && value.name) || themeLabel(fallback) || 'Imported theme';
  const id = galleryId ? `gallery-${galleryId}` : crypto.getRandomValues(new Uint32Array(3)).join('-');
  return { name: `custom-${id}`, label, scheme, background: themeGround(background, scheme), foreground, accent };
}

export async function importThemeFile(file: File): Promise<LocalPalette[]> {
  if (file.size > MAX_BYTES) throw new Error('Choose a theme file no larger than 1 MB.');
  const text = await file.text();
  let data: unknown;
  try {
    data = parseThemeJson(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  const variants = parseTweakcn(data);
  const fallback = file.name.replace(/\.json$/i, '');
  return (variants.length ? variants : [data]).map((item) => palette(item, fallback));
}

export async function importGalleryTheme(id: string): Promise<LocalPalette> {
  if (!/^[a-z0-9-]{1,72}$/.test(id)) throw new Error('Unknown gallery theme.');
  const response = await fetch(`/themes/${id}.json`, { mode: 'same-origin', redirect: 'error' });
  if (!response.ok) throw new Error('This gallery theme is unavailable. Try again when connected.');
  return palette(await response.json(), id, id);
}
