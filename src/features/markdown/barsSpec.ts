/**
 * Parser for `bars` fenced code blocks: a ranked list of labelled bars with
 * values, optional colours, a note and sources.
 *
 * The wire format is JSON, kept small so an assistant can emit it reliably:
 *
 * ```bars
 * {
 *   "title": "Sugar per 100 ml",
 *   "unit": "g",
 *   "items": [
 *     { "label": "Sprite", "value": 3.8 },
 *     { "label": "Coca-Cola", "value": 3.65, "color": "#E41E2B" }
 *   ],
 *   "note": "Approximate industry figures.",
 *   "sources": [{ "title": "Power Brands", "url": "https://example.com" }]
 * }
 * ```
 *
 * Contract:
 * - `items` is required: 1..30 entries, each with a non-empty `label` (at most
 *   80 characters) and a finite `value` of at least 0. Anything else makes the
 *   block invalid, and the caller falls back to a normal code block.
 * - `title`, `unit` and `note` are cut to 140, 16 and 400 characters rather than
 *   failing the block, as source titles are cut to 80.
 * - `color` is cosmetic. It is kept only when it is `#RGB`, `#RRGGBB` or a
 *   theme token (`accent`, `chart-1` to `chart-5`, `muted`); any other value is
 *   ignored, so no author text ever reaches a CSS property.
 * - `sources` entries are kept only when `url` is an http(s) URL; the others
 *   are dropped. The URL is stored in its parsed, normalised form.
 * - Unknown fields are ignored.
 */

export const BARS_COLOR_TOKENS = ['accent', 'chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'muted'] as const;
export type BarsColorToken = (typeof BARS_COLOR_TOKENS)[number];

export type BarsSort = 'desc' | 'asc' | 'none';

/** A fill colour: a hex literal, or a theme token the renderer maps to a CSS variable. */
export type BarsColor =
  | { kind: 'hex'; value: string }
  | { kind: 'token'; value: BarsColorToken };

export interface BarsItem {
  label: string;
  value: number;
  color?: BarsColor;
}

export interface BarsSource {
  title: string;
  url: string;
}

export interface BarsSpec {
  title?: string;
  unit?: string;
  /** Decimal places shown for every value. */
  decimals: number;
  /** The value a full track stands for. */
  max: number;
  sort: BarsSort;
  /** Items in display order, after sorting. */
  items: BarsItem[];
  note?: string;
  sources: BarsSource[];
}

export type BarsParseResult =
  | { ok: true; spec: BarsSpec }
  | { ok: false; error: string };

export const BARS_LIMITS = {
  source: 32_000,
  items: 30,
  label: 80,
  title: 140,
  unit: 16,
  note: 400,
  sources: 8,
  sourceTitle: 80,
  decimals: 4,
} as const;

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

class BarsSpecError extends Error {}

function fail(message: string): never {
  throw new BarsSpecError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A caption-like string: trimmed and cut to `max` characters, like a source title. */
function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(`${field} must be a string`);
  return value.trim().slice(0, max) || undefined;
}

/** Decimal places a number needs, read from its shortest string form (1e-7 included). */
function decimalPlaces(value: number): number {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const fraction = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, fraction - Number(exponent));
}

function parseColor(value: unknown): BarsColor | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (HEX_COLOR.test(trimmed)) return { kind: 'hex', value: trimmed };
  const token = trimmed.toLowerCase();
  if ((BARS_COLOR_TOKENS as readonly string[]).includes(token)) {
    return { kind: 'token', value: token as BarsColorToken };
  }
  return undefined;
}

function parseSource(value: unknown): BarsSource | null {
  if (!isRecord(value) || typeof value.url !== 'string') return null;

  let url: URL;
  try {
    url = new URL(value.url.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  const given = typeof value.title === 'string' ? value.title.trim().slice(0, BARS_LIMITS.sourceTitle) : '';
  return { title: given || url.hostname.replace(/^www\./, ''), url: url.href };
}

function validateBarsSpec(raw: unknown): BarsSpec {
  if (!isRecord(raw)) fail('Bars spec must be a JSON object');

  const title = optionalString(raw.title, 'title', BARS_LIMITS.title);
  const unit = optionalString(raw.unit, 'unit', BARS_LIMITS.unit);
  const note = optionalString(raw.note, 'note', BARS_LIMITS.note);

  if (!Array.isArray(raw.items) || raw.items.length === 0) fail('items must be a non-empty array');
  if (raw.items.length > BARS_LIMITS.items) fail(`items is limited to ${BARS_LIMITS.items} entries`);

  let items: BarsItem[] = raw.items.map((value, index) => {
    if (!isRecord(value)) fail(`items[${index}] must be an object`);
    if (typeof value.label !== 'string') fail(`items[${index}].label must be a string`);
    const label = value.label.trim();
    if (!label) fail(`items[${index}].label is required`);
    if (label.length > BARS_LIMITS.label) {
      fail(`items[${index}].label is too long (max ${BARS_LIMITS.label} characters)`);
    }
    if (typeof value.value !== 'number' || !Number.isFinite(value.value) || value.value < 0) {
      fail(`items[${index}].value must be a number of at least 0`);
    }
    const color = parseColor(value.color);
    return { label, value: value.value, ...(color ? { color } : {}) };
  });

  let sort: BarsSort = 'none';
  if (raw.sort !== undefined && raw.sort !== null) {
    if (raw.sort !== 'desc' && raw.sort !== 'asc' && raw.sort !== 'none') {
      fail('sort must be "desc", "asc" or "none"');
    }
    sort = raw.sort;
  }
  if (sort !== 'none') {
    // Array.prototype.sort is stable, so equal values keep the author's order.
    items = [...items].sort((a, b) => (sort === 'desc' ? b.value - a.value : a.value - b.value));
  }

  const largest = Math.max(...items.map((item) => item.value));
  let max = largest;
  if (raw.max !== undefined && raw.max !== null) {
    if (typeof raw.max !== 'number' || !Number.isFinite(raw.max) || raw.max <= 0) {
      fail('max must be a number greater than 0');
    }
    max = raw.max;
  }

  let decimals = Math.min(BARS_LIMITS.decimals, Math.max(...items.map((item) => decimalPlaces(item.value))));
  if (raw.decimals !== undefined && raw.decimals !== null) {
    if (typeof raw.decimals !== 'number' || !Number.isFinite(raw.decimals)) {
      fail('decimals must be a number');
    }
    decimals = Math.min(BARS_LIMITS.decimals, Math.max(0, Math.round(raw.decimals)));
  }

  let sources: BarsSource[] = [];
  if (raw.sources !== undefined && raw.sources !== null) {
    if (!Array.isArray(raw.sources)) fail('sources must be an array');
    sources = raw.sources
      .slice(0, BARS_LIMITS.sources)
      .map(parseSource)
      .filter((source): source is BarsSource => source !== null);
  }

  return { title, unit, decimals, max, sort, items, note, sources };
}

/** Parse a fenced `bars` payload. Never throws: invalid input returns ok:false. */
export function parseBarsSpec(source: string): BarsParseResult {
  if (typeof source !== 'string' || source.length > BARS_LIMITS.source) {
    return { ok: false, error: 'Bars spec is too large' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { ok: false, error: 'Bars spec is not valid JSON' };
  }

  try {
    return { ok: true, spec: validateBarsSpec(raw) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof BarsSpecError ? error.message : 'Invalid bars spec',
    };
  }
}

/**
 * A value as the list shows it: fixed decimals, then the unit. The number follows the
 * reader's locale; `locale` pins it (tests).
 */
export function formatBarsValue(value: number, spec: Pick<BarsSpec, 'decimals' | 'unit'>, locale?: string): string {
  const number = value.toLocaleString(locale, {
    minimumFractionDigits: spec.decimals,
    maximumFractionDigits: spec.decimals,
  });
  if (!spec.unit) return number;
  // A percent or degree sign sits against its number; any other unit follows after a space.
  return /^[%°‰]/.test(spec.unit) ? `${number}${spec.unit}` : `${number}\u00A0${spec.unit}`;
}

/** How much of the track a value fills, as a percentage rounded to two places. */
export function barsFillPercent(value: number, max: number): number {
  if (!(max > 0)) return 0;
  return Math.round(Math.min(1, Math.max(0, value / max)) * 10_000) / 100;
}
