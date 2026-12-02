import { describe, expect, it } from 'vitest';
import { BARS_SAMPLE_JSON } from './barsSample';
import { barsFillPercent, formatBarsValue, parseBarsSpec, type BarsSpec } from './barsSpec';

function parse(value: unknown) {
  return parseBarsSpec(typeof value === 'string' ? value : JSON.stringify(value));
}

function spec(value: unknown): BarsSpec {
  const result = parse(value);
  if (!result.ok) throw new Error(result.error);
  return result.spec;
}

function error(value: unknown): string {
  const result = parse(value);
  if (result.ok) throw new Error('expected the spec to be invalid');
  return result.error;
}

const ONE = { items: [{ label: 'A', value: 1 }] };

describe('parseBarsSpec: the sample', () => {
  it('parses the reference payload', () => {
    const parsed = spec(BARS_SAMPLE_JSON);

    expect(parsed.title).toBe('Sugar per 100 ml');
    expect(parsed.unit).toBe('g');
    expect(parsed.max).toBe(4);
    expect(parsed.decimals).toBe(2);
    expect(parsed.items.map((item) => item.label)).toEqual(['Sprite', '7UP', 'Coca-Cola', 'Dr Pepper', 'Club soda']);
    expect(parsed.items[2].color).toEqual({ kind: 'hex', value: '#E41E2B' });
    expect(parsed.note).toContain('Approximate industry figures');
    expect(parsed.sources.map((source) => source.title)).toEqual(['Power Brands', 'Beverage Review']);
  });
});

describe('parseBarsSpec: defaults', () => {
  it('needs only items, and fills the rest in', () => {
    const parsed = spec({ items: [{ label: 'A', value: 2 }, { label: 'B', value: 5 }] });

    expect(parsed).toMatchObject({ decimals: 0, max: 5, sort: 'none', sources: [] });
    expect(parsed.title).toBeUndefined();
    expect(parsed.unit).toBeUndefined();
    expect(parsed.note).toBeUndefined();
  });

  it('defaults max to the largest value, and ignores a null max', () => {
    expect(spec({ items: [{ label: 'A', value: 3 }, { label: 'B', value: 9 }] }).max).toBe(9);
    expect(spec({ ...ONE, max: null }).max).toBe(1);
  });

  it('takes the decimals of the most precise value', () => {
    expect(spec({ items: [{ label: 'A', value: 3.8 }, { label: 'B', value: 3.65 }] }).decimals).toBe(2);
    expect(spec({ items: [{ label: 'A', value: 12 }, { label: 'B', value: 7 }] }).decimals).toBe(0);
    expect(spec({ items: [{ label: 'A', value: 0.00012 }] }).decimals).toBe(4);
    expect(spec({ items: [{ label: 'A', value: 1e-7 }] }).decimals).toBe(4);
  });

  it('caps decimals at 4, whether inferred or asked for', () => {
    expect(spec({ items: [{ label: 'A', value: 0.123456 }] }).decimals).toBe(4);
    expect(spec({ ...ONE, decimals: 9 }).decimals).toBe(4);
  });

  it('uses an explicit decimals, rounded and never below 0', () => {
    expect(spec({ items: [{ label: 'A', value: 3.65 }], decimals: 0 }).decimals).toBe(0);
    expect(spec({ ...ONE, decimals: 1.6 }).decimals).toBe(2);
    expect(spec({ ...ONE, decimals: -3 }).decimals).toBe(0);
  });

  it('trims strings and treats blank ones as absent', () => {
    const parsed = spec({ title: '  Title  ', unit: ' ', note: '', items: [{ label: '  A  ', value: 1 }] });

    expect(parsed.title).toBe('Title');
    expect(parsed.unit).toBeUndefined();
    expect(parsed.note).toBeUndefined();
    expect(parsed.items[0].label).toBe('A');
  });

  it('ignores unknown fields', () => {
    const parsed = spec({ ...ONE, subtitle: 'ignored', items: [{ label: 'A', value: 1, icon: 'zap' }] });

    expect(parsed.items).toEqual([{ label: 'A', value: 1 }]);
    expect(parsed).not.toHaveProperty('subtitle');
  });
});

describe('parseBarsSpec: sort and max', () => {
  const items = [
    { label: 'B', value: 2 },
    { label: 'A', value: 5 },
    { label: 'C', value: 2 },
    { label: 'D', value: 9 },
  ];

  it('keeps the order written for none, and when sort is absent', () => {
    expect(spec({ items }).items.map((item) => item.label)).toEqual(['B', 'A', 'C', 'D']);
    expect(spec({ items, sort: 'none' }).items.map((item) => item.label)).toEqual(['B', 'A', 'C', 'D']);
  });

  it('sorts descending, with ties in the order written', () => {
    expect(spec({ items, sort: 'desc' }).items.map((item) => item.label)).toEqual(['D', 'A', 'B', 'C']);
  });

  it('sorts ascending, with ties in the order written', () => {
    expect(spec({ items, sort: 'asc' }).items.map((item) => item.label)).toEqual(['B', 'C', 'A', 'D']);
  });

  it('takes an explicit max, also one below the largest value', () => {
    expect(spec({ items, max: 20 }).max).toBe(20);
    expect(spec({ items, max: 3 }).max).toBe(3);
  });

  it('computes fills against max and clamps them to the track', () => {
    expect(barsFillPercent(3.8, 4)).toBe(95);
    expect(barsFillPercent(0, 4)).toBe(0);
    expect(barsFillPercent(8, 4)).toBe(100);
    expect(barsFillPercent(1, 3)).toBe(33.33);
    expect(barsFillPercent(5, 0)).toBe(0);
  });
});

describe('parseBarsSpec: values as shown', () => {
  it('shows every value with the same decimals, then the unit', () => {
    const parsed = spec({ items: [{ label: 'A', value: 3.8 }, { label: 'B', value: 3.65 }], unit: 'g' });

    expect(formatBarsValue(3.8, parsed, 'en-US')).toBe('3.80\u00A0g');
    expect(formatBarsValue(3.65, parsed, 'en-US')).toBe('3.65\u00A0g');
  });

  it('writes the number the way the reader\'s locale does', () => {
    const parsed = spec({ items: [{ label: 'A', value: 3.8 }, { label: 'B', value: 3.65 }], unit: 'g' });

    expect(formatBarsValue(3.8, parsed, 'de-DE')).toBe('3,80\u00A0g');
  });

  it('puts a percent or degree sign against the number, and shows no unit when there is none', () => {
    expect(formatBarsValue(45, { decimals: 0, unit: '%' }, 'en-US')).toBe('45%');
    expect(formatBarsValue(21, { decimals: 0, unit: '°C' }, 'en-US')).toBe('21°C');
    expect(formatBarsValue(45, { decimals: 0 }, 'en-US')).toBe('45');
  });
});

describe('parseBarsSpec: invalid input', () => {
  it('rejects text that is not JSON, and an oversized source', () => {
    expect(error('```bars')).toMatch(/not valid JSON/);
    expect(error('{"items": [')).toMatch(/not valid JSON/);
    expect(error('x'.repeat(40_000))).toMatch(/too large/);
  });

  it('rejects JSON that is not an object', () => {
    expect(error([{ label: 'A', value: 1 }])).toMatch(/must be a JSON object/);
    expect(error('null')).toMatch(/must be a JSON object/);
    expect(error('3')).toMatch(/must be a JSON object/);
  });

  it('needs 1 to 30 items', () => {
    expect(error({})).toMatch(/items must be a non-empty array/);
    expect(error({ items: [] })).toMatch(/items must be a non-empty array/);
    expect(error({ items: 'A' })).toMatch(/items must be a non-empty array/);
    expect(spec({ items: Array.from({ length: 30 }, (_, i) => ({ label: `L${i}`, value: i })) }).items).toHaveLength(30);
    expect(error({ items: Array.from({ length: 31 }, (_, i) => ({ label: `L${i}`, value: i })) })).toMatch(/limited to 30/);
  });

  it('needs an object with a non-empty label of at most 80 characters', () => {
    expect(error({ items: ['A'] })).toMatch(/items\[0\] must be an object/);
    expect(error({ items: [{ value: 1 }] })).toMatch(/items\[0\]\.label must be a string/);
    expect(error({ items: [{ label: 4, value: 1 }] })).toMatch(/label must be a string/);
    expect(error({ items: [{ label: '   ', value: 1 }] })).toMatch(/label is required/);
    expect(spec({ items: [{ label: 'x'.repeat(80), value: 1 }] }).items).toHaveLength(1);
    expect(error({ items: [{ label: 'x'.repeat(81), value: 1 }] })).toMatch(/too long/);
  });

  it('needs a finite value of at least 0', () => {
    expect(error({ items: [{ label: 'A' }] })).toMatch(/value must be a number/);
    expect(error({ items: [{ label: 'A', value: '3.5' }] })).toMatch(/value must be a number/);
    expect(error({ items: [{ label: 'A', value: null }] })).toMatch(/value must be a number/);
    expect(error({ items: [{ label: 'A', value: -0.1 }] })).toMatch(/value must be a number/);
    // 1e999 parses to Infinity.
    expect(error('{"items":[{"label":"A","value":1e999}]}')).toMatch(/value must be a number/);
    expect(spec({ items: [{ label: 'A', value: 0 }] }).items[0].value).toBe(0);
  });

  it('rejects an unknown sort, and a max that is not above 0', () => {
    expect(error({ ...ONE, sort: 'random' })).toMatch(/sort must be/);
    expect(error({ ...ONE, sort: 1 })).toMatch(/sort must be/);
    expect(error({ ...ONE, max: 0 })).toMatch(/max must be/);
    expect(error({ ...ONE, max: -5 })).toMatch(/max must be/);
    expect(error({ ...ONE, max: '4' })).toMatch(/max must be/);
  });

  it('rejects decimals that is not a number, and fields of the wrong type or length', () => {
    expect(error({ ...ONE, decimals: '2' })).toMatch(/decimals must be a number/);
    expect(error({ ...ONE, title: 5 })).toMatch(/title must be a string/);
    expect(error({ ...ONE, sources: 'https://example.com' })).toMatch(/sources must be an array/);
  });

  it('cuts a title, unit or note that is over its limit instead of failing the block', () => {
    const long = spec({ ...ONE, title: 'x'.repeat(141), unit: 'tokens per second', note: 'n'.repeat(401) });
    expect(long.title).toBe('x'.repeat(140));
    expect(long.unit).toBe('tokens per second'.slice(0, 16));
    expect(long.note).toBe('n'.repeat(400));
    // At the limit nothing is cut.
    const atLimit = spec({ ...ONE, title: 'x'.repeat(140), unit: 'u'.repeat(16), note: 'n'.repeat(400) });
    expect(atLimit.title).toHaveLength(140);
    expect(atLimit.unit).toHaveLength(16);
    expect(atLimit.note).toHaveLength(400);
  });
});

describe('parseBarsSpec: colours', () => {
  const color = (value: unknown) => spec({ items: [{ label: 'A', value: 1, color: value }] }).items[0].color;

  it('keeps #RGB and #RRGGBB', () => {
    expect(color('#E41E2B')).toEqual({ kind: 'hex', value: '#E41E2B' });
    expect(color('#abc')).toEqual({ kind: 'hex', value: '#abc' });
    expect(color('  #7a2335 ')).toEqual({ kind: 'hex', value: '#7a2335' });
  });

  it('keeps the theme tokens, in any case', () => {
    for (const token of ['accent', 'chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'muted']) {
      expect(color(token)).toEqual({ kind: 'token', value: token });
    }
    expect(color('Chart-3')).toEqual({ kind: 'token', value: 'chart-3' });
  });

  it('ignores everything else, so nothing but a hex or a token can reach CSS', () => {
    for (const hostile of [
      'red',
      'rgb(255,0,0)',
      'hsl(0 100% 50%)',
      '#12',
      '#12345',
      '#1234567',
      '#12345g',
      '#E41E2B80',
      'var(--color-primary)',
      'chart-6',
      'url(javascript:alert(1))',
      '#fff; background: url(https://evil.test/x)',
      'red; position: fixed',
      '#fff}</style><script>alert(1)</script>',
      'expression(alert(1))',
      '',
      7,
      true,
      null,
      { kind: 'hex', value: '#fff' },
      ['#fff'],
    ]) {
      expect(color(hostile), JSON.stringify(hostile)).toBeUndefined();
    }
  });

  it('still draws an item whose colour was ignored', () => {
    expect(spec({ items: [{ label: 'A', value: 1, color: 'url(x)' }] }).items).toEqual([{ label: 'A', value: 1 }]);
  });
});

describe('parseBarsSpec: sources', () => {
  const sources = (value: unknown) => spec({ ...ONE, sources: value }).sources;

  it('keeps http and https sources with their titles and a normalised url', () => {
    expect(sources([
      { title: 'Power Brands', url: 'https://example.com/a?x=1' },
      { title: 'Plain', url: 'http://example.org' },
    ])).toEqual([
      { title: 'Power Brands', url: 'https://example.com/a?x=1' },
      { title: 'Plain', url: 'http://example.org/' },
    ]);
  });

  it('names a source without a title after its host', () => {
    expect(sources([{ url: 'https://www.example.com/page' }])).toEqual([
      { title: 'example.com', url: 'https://www.example.com/page' },
    ]);
    expect(sources([{ title: '  ', url: 'https://docs.example.com/' }])[0].title).toBe('docs.example.com');
  });

  it('drops a source whose url is not http(s), so nothing else reaches an href', () => {
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://example.com/x',
      '//example.com/x',
      '/relative/path',
      'example.com',
      '',
      '   ',
      'https://',
      'not a url',
      5,
      null,
      undefined,
    ]) {
      expect(sources([{ title: 'T', url }, { title: 'Good', url: 'https://example.com/ok' }]), JSON.stringify(url))
        .toEqual([{ title: 'Good', url: 'https://example.com/ok' }]);
    }
  });

  it('drops entries that are not objects, and keeps the valid ones around them', () => {
    expect(sources(['https://example.com', null, 4, { title: 'A', url: 'https://example.com/a' }]))
      .toEqual([{ title: 'A', url: 'https://example.com/a' }]);
  });

  it('shortens a long title instead of rejecting the block, and keeps at most 8 sources', () => {
    expect(sources([{ title: 'x'.repeat(200), url: 'https://example.com' }])[0].title).toHaveLength(80);
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `S${i}`, url: `https://example.com/${i}` }));
    expect(sources(many)).toHaveLength(8);
  });
});
