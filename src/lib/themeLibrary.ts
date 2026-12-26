/** A local theme is data, not CSS. Never persist the original document, token names or URLs. */
export interface LocalPalette {
  name: `custom-${string}`;
  label: string;
  scheme: 'light' | 'dark';
  background: string;
  foreground: string;
  accent: string;
}

export const LIBRARY_KEY = 'nerve:themes';
const LIMIT = 48;
const CHANGE = 'nerve:themes-changed';
const HEX = /^#[0-9a-f]{6}$/i;

export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Mix towards white or black just far enough to pass the given luminance threshold. */
export function tone(hex: string, target: number, lighter: boolean): string {
  const passes = (value: string) => lighter ? luminance(value) >= target : luminance(value) <= target;
  if (passes(hex)) return hex;
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const mix = (share: number) => '#' + channels.map((c) => Math.round(c + ((lighter ? 255 : 0) - c) * share / 256).toString(16).padStart(2, '0')).join('');
  let low = 0;
  let high = 256;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (passes(mix(mid))) high = mid;
    else low = mid;
  }
  return mix(high);
}

/** Keep enough room for the Workbench lamps and for words on elevated surfaces. */
export function themeGround(hex: string, scheme: LocalPalette['scheme']): string {
  return scheme === 'dark' ? tone(hex, 0.012, false) : tone(hex, 0.76, true);
}

export function themeLabel(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 64).trimEnd() : '';
}

function storedPalette(value: unknown): LocalPalette | undefined {
  if (!value || typeof value !== 'object') return;
  const { name, label, scheme, background, foreground, accent } = value as Partial<LocalPalette>;
  if (typeof name !== 'string' || !/^custom-[a-z0-9-]{1,80}$/.test(name) || !label || label !== themeLabel(label)) return;
  if (scheme !== 'dark' && scheme !== 'light') return;
  if (typeof background !== 'string' || !HEX.test(background) || typeof foreground !== 'string' || !HEX.test(foreground)
    || typeof accent !== 'string' || !HEX.test(accent)) return;
  return { name, label, scheme, background: themeGround(background, scheme), foreground, accent };
}

function decode(raw: string | null): LocalPalette[] {
  if (!raw || raw.length > 65536) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const palettes = new Map<string, LocalPalette>();
  for (const entry of data.slice(0, LIMIT)) {
    const palette = storedPalette(entry);
    if (palette && !palettes.has(palette.name)) palettes.set(palette.name, palette);
  }
  return [...palettes.values()];
}

export function loadPalettes(storage?: Pick<Storage, 'getItem'>): LocalPalette[] {
  try {
    return decode((storage ?? localStorage).getItem(LIBRARY_KEY));
  } catch {
    return [];
  }
}

/** Write an entire import (including light/dark pairs) at once. Never overwrite on a failed read. */
export function updatePalettes(add: LocalPalette[], remove?: LocalPalette['name']): void {
  const current = decode(localStorage.getItem(LIBRARY_KEY));
  const next = [...add, ...current.filter(({ name }) => name !== remove && !add.some((item) => item.name === name))];
  if (next.length > LIMIT) throw new Error(`Remove a theme first. This browser can keep ${LIMIT} imported themes.`);
  const raw = JSON.stringify(next);
  localStorage.setItem(LIBRARY_KEY, raw);
  if (localStorage.getItem(LIBRARY_KEY) !== raw) throw new Error('This browser did not keep the theme library.');
  window.dispatchEvent(new Event(CHANGE));
}

export function watchPalettes(refresh: () => void) {
  const changed = (event: StorageEvent) => {
    if (event.key === LIBRARY_KEY || event.key === null) refresh();
  };
  window.addEventListener(CHANGE, refresh);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(CHANGE, refresh);
    window.removeEventListener('storage', changed);
  };
}
