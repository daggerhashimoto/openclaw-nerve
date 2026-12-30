import { describe, expect, it } from 'vitest';
import { themeGallery } from './themeGallery';
import { themeGround } from './themeLibrary';
import { localTheme, themes } from './themes';

type Rgb = readonly [number, number, number];

/** A color as it shows: a see-through one lies over what is under it. */
function shown(value: string, under: Rgb = [0, 0, 0]): Rgb {
  const hex = value.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)];
  const parts = value.match(/^rgba\(([\d.]+), ([\d.]+), ([\d.]+), ([\d.]+)\)$/);
  if (!parts) throw new Error(`Not a color this test can read: ${value}`);
  const [r, g, b, alpha] = parts.slice(1).map(Number);
  return [r * alpha + under[0] * (1 - alpha), g * alpha + under[1] * (1 - alpha), b * alpha + under[2] * (1 - alpha)];
}

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const WORDS = ['foreground', 'heading', 'muted-foreground', 'live-text', 'operator-text', 'red-text', 'info'];
/** The sheet, cards, finished cards, and toasts, menus and the card in the hand. */
const GROUNDS = ['background', 'card', 'plate', 'plate-rest', 'popover'];

const imported = [
  ...themeGallery,
  ...(['light', 'dark'] as const).map((type) => ({
    id: `low-contrast-${type}`, name: 'Low contrast', type, background: '#888888', foreground: '#888888', accent: '#888888',
  })),
].map(({ id, name, type, background, foreground, accent }) => localTheme({
  name: `custom-${id}`, label: name, scheme: type, background: themeGround(background, type), foreground, accent,
}));

describe.each([...Object.values(themes), ...imported])('$name', ({ colors, scheme }) => {
  const color = (token: string, under?: Rgb) => shown(colors[`--color-${token}`], under);

  it('has only colors that can be read here', () => {
    for (const value of Object.values(colors)) expect(() => shown(value)).not.toThrow();
  });

  it('says that a file is ready in words that can be read on its tile', () => {
    const heading = color('heading');
    // As box.css mixes it: 70% green in the heading color
    const ready = color('green').map((channel, index) => channel * 0.7 + heading[index] * 0.3) as unknown as Rgb;
    expect(contrast(ready, color('background'))).toBeGreaterThanOrEqual(4.8);
  });

  it('writes every word at 4.8 to 1 or better on the ground and on cards', () => {
    for (const ground of GROUNDS) {
      for (const word of WORDS) {
        expect(contrast(color(word), color(ground)), `${word} on ${ground}`).toBeGreaterThanOrEqual(4.8);
      }
    }
  });

  it('keeps the words of a control readable on its faint fill', () => {
    for (const ground of ['background', 'plate']) {
      const fill = color('sheet', color(ground));
      for (const word of ['heading', 'foreground', 'muted-foreground', 'red-text']) {
        expect(contrast(color(word), fill), `${word} on sheet on ${ground}`).toBeGreaterThanOrEqual(4.8);
      }
    }
  });

  it('writes white at 4.8 to 1 on everything solid blue', () => {
    for (const blue of ['primary', 'primary-hover', 'live']) {
      expect(contrast(color('primary-foreground'), color(blue)), blue).toBeGreaterThanOrEqual(4.8);
    }
  });

  it('keeps the letters of a working, waiting and failed agent key readable on their fill', () => {
    const mix = (one: Rgb, share: number, other: Rgb) => one.map((channel, index) => channel * share + other[index] * (1 - share)) as unknown as Rgb;
    const tint = scheme === 'dark' ? 0.22 : 0.16;
    const letters = {
      live: color('live-text'),
      operator: color('operator-text'),
      red: mix(color('red-text'), 0.82, color('heading')),
    };
    for (const [state, letter] of Object.entries(letters)) {
      expect(contrast(letter, mix(color(state), tint, color('background'))), state).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('draws the lines of fields, and the lamps that say something, at 3 to 1', () => {
    for (const ground of ['background', 'plate']) {
      for (const token of ['input', 'live', 'red', 'muted-foreground']) {
        expect(contrast(color(token), color(ground)), `${token} on ${ground}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('writes on the bars, which stand apart from the ground without shouting', () => {
    for (const word of WORDS) expect(contrast(color(word), color('bar')), word).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color('bar'), color('background'))).toBeGreaterThanOrEqual(1.07);
    expect(contrast(color('bar'), color('background'))).toBeLessThanOrEqual(1.2);
  });

  it('keeps your own words readable while you write them, and the words on Send', () => {
    expect(contrast(color('heading'), color('written'))).toBeGreaterThanOrEqual(7);
    expect(contrast(color('foreground'), color('written'))).toBeGreaterThanOrEqual(7);
    expect(contrast(color('red-text'), color('written'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color('send-ink'), color('operator'))).toBeGreaterThanOrEqual(7);
  });

  it('writes code and the editor at 4.5 to 1 on their own grounds', () => {
    const own = (token: string) => shown(colors[`--${token}`]);
    for (const token of ['code-ink', 'code-muted', 'code-added', 'code-removed']) {
      expect(contrast(own(token), own('code-ground')), token).toBeGreaterThanOrEqual(4.5);
    }
    for (const token of ['editor-ink', 'editor-heading', 'editor-muted', 'editor-mark', 'editor-name', 'editor-code', 'editor-error']) {
      expect(contrast(own(token), own('editor-ground')), token).toBeGreaterThanOrEqual(4.5);
    }
  });
});
