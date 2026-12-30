type Channels = [number, number, number]; // sRGB, 0..1
interface ImportedTheme {
  name: string;
  type: 'dark' | 'light';
  colors: Record<string, string>;
}

function invalidColor(): never {
  throw new Error('Invalid tweakcn color. Use a literal hex, RGB, HSL or OKLCH value.');
}

function decimal(text: string): number {
  if (!/^[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?$/.test(text)) invalidColor();
  const value = Number(text);
  return Number.isFinite(value) ? value : invalidColor();
}

function fraction(text: string, scale = 1): number {
  const value = text.endsWith('%') ? decimal(text.slice(0, -1)) / 100 : decimal(text) / scale;
  return value >= 0 && value <= 1 ? value : invalidColor();
}

function degrees(text: string): number {
  const unit = text.match(/deg$|grad$|rad$|turn$/)?.[0];
  const angle = decimal(unit ? text.slice(0, -unit.length) : text);
  const scale = unit === 'turn' ? 360 : unit === 'rad' ? 180 / Math.PI : unit === 'grad' ? 0.9 : 1;
  const hue = (angle * scale) % 360;
  return Number.isFinite(hue) ? (hue + 360) % 360 : invalidColor();
}

function fromHsl(hue: number, saturation: number, lightness: number): Channels {
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    return lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

function encodeSrgb(linear: number): number {
  const value = Math.max(0, Math.min(1, linear));
  return value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
}

// OKLCH → Oklab → linear sRGB (CSS Color 4), clipping out-of-gamut channels.
function fromOklch(lightness: number, chroma: number, hue: number): Channels {
  const radians = hue * Math.PI / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    encodeSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encodeSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encodeSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s),
  ];
}

// Registry borders and inputs often have alpha. Flatten them over this mode's
// own background, which must itself be opaque. Never hand CSS to a browser.
function parseColor(value: unknown, background?: Channels): Channels {
  if (typeof value !== 'string' || value.length > 128) invalidColor();
  const text = value.trim().toLowerCase();
  let channels: Channels;
  let alpha = 1;
  if (/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/.test(text)) {
    const hex = text.length <= 5 ? text.slice(1).replace(/./g, '$&$&') : text.slice(1);
    const byte = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255;
    channels = [byte(0), byte(2), byte(4)];
    if (hex.length === 8) alpha = byte(6);
  } else {
    // Older shadcn registries use bare space-separated HSL triples.
    const fn = /^(rgba?|hsla?|oklch)\(([^()]*)\)$/.exec(text);
    const model = fn?.[1] ?? 'hsl';
    const body = fn?.[2] ?? text;
    const legacy = body.includes(',');
    if (legacy && (!fn || model === 'oklch' || body.includes('/'))) invalidColor();
    const parts = legacy ? body.split(',') : body.split('/');
    if (parts.length > (legacy ? 4 : 2)) invalidColor();
    const opacity = legacy ? parts[3] : parts[1];
    if (opacity !== undefined) alpha = fraction(opacity.trim());
    const components = legacy ? parts.slice(0, 3).map(part => part.trim()) : parts[0].trim().split(/\s+/);
    if (components.length !== 3) invalidColor();
    const [x, y, z] = components;
    if (model === 'oklch') {
      channels = fromOklch(fraction(x), fraction(y, 0.4) * 0.4, degrees(z));
    } else if (model.startsWith('rgb')) {
      if (legacy && components.some(part => part.endsWith('%') !== x.endsWith('%'))) invalidColor();
      channels = [fraction(x, 255), fraction(y, 255), fraction(z, 255)];
    } else {
      if (!y.endsWith('%') || !z.endsWith('%')) invalidColor();
      channels = fromHsl(degrees(x), fraction(y), fraction(z));
    }
  }
  if (alpha === 1) return channels;
  if (!background) throw new Error('The tweakcn background must be opaque.');
  for (let i = 0; i < 3; i++) channels[i] = channels[i] * alpha + background[i] * (1 - alpha);
  return channels;
}

function toHex(channels: Channels): string {
  return '#' + channels.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

const roles = {
  foreground: 'editor.foreground',
  primary: 'button.background',
  'primary-foreground': 'button.foreground',
  ring: 'focusBorder',
  card: 'panel.background',
  muted: 'editorGroupHeader.tabsBackground',
  'muted-foreground': 'descriptionForeground',
  sidebar: 'sideBar.background',
  'sidebar-foreground': 'sideBar.foreground',
  'sidebar-border': 'sideBar.border',
  popover: 'editorWidget.background',
  border: 'panel.border',
  input: 'input.border',
  accent: 'list.activeSelectionBackground',
  'accent-foreground': 'list.activeSelectionForeground',
  destructive: 'errorForeground',
};

function modeColors(mode: unknown): Record<string, string> {
  if (typeof mode !== 'object' || !mode || Array.isArray(mode) || !('background' in mode) || !('foreground' in mode)) {
    throw new Error('Each tweakcn mode needs background and foreground colors.');
  }
  const background = parseColor(mode.background);
  const colors: Record<string, string> = { 'editor.background': toHex(background) };
  const tokens = mode as Record<string, unknown>;
  for (const [key, role] of Object.entries(roles)) {
    if (key in tokens) colors[role] = toHex(parseColor(tokens[key], background));
  }
  colors['button.background'] ??= colors.focusBorder ?? colors['list.activeSelectionBackground'] ?? colors['editor.foreground'];
  colors.focusBorder ??= colors['button.background'];
  colors['panel.background'] ??= colors['editor.background'];
  colors['editorGroupHeader.tabsBackground'] ??= colors['panel.background'];
  colors['sideBar.background'] ??= colors['editorGroupHeader.tabsBackground'];
  colors['activityBar.background'] = colors['sideBar.background'];
  return colors;
}

/** Convert only the color roles of a tweakcn/shadcn registry item, never its CSS or files. */
export function parseTweakcn(value: unknown): ImportedTheme[] {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return [];
  const item = value as Record<string, unknown>;
  if (!('cssVars' in item) && item.type !== 'registry:style' && item.type !== 'registry:theme') return [];
  const vars = item.cssVars;
  if (typeof vars !== 'object' || !vars || Array.isArray(vars) || !('light' in vars || 'dark' in vars)) {
    throw new Error('Expected tweakcn cssVars with a light or dark mode.');
  }
  const title = typeof item.title === 'string' && item.title.trim();
  const name = typeof item.name === 'string' && item.name.trim();
  const label = title || name || 'Tweakcn';
  const themes: ImportedTheme[] = [];
  if ('light' in vars) themes.push({ name: `${label} Light`, type: 'light', colors: modeColors(vars.light) });
  if ('dark' in vars) themes.push({ name: `${label} Dark`, type: 'dark', colors: modeColors(vars.dark) });
  return themes;
}
