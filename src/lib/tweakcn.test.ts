import { describe, expect, it } from 'vitest';
import { parseTweakcn } from './tweakcn';

const light = { background: '#fff', foreground: '#000', primary: '#abc' };

describe('parseTweakcn', () => {
  it('imports both registry modes independently and leaves CSS, typography and files behind', () => {
    const themes = parseTweakcn({
      type: 'registry:style', name: 'modern-minimal', title: 'Modern Minimal',
      css: { body: { background: 'url(https://example.invalid)' } },
      files: [{ content: 'alert(1)' }],
      cssVars: {
        theme: { 'tracking-wide': 'calc(var(--tracking-normal) + 0.025em)' },
        light: {
          background: 'oklch(1.0000 0 0)', foreground: 'oklch(0.3211 0 0)',
          primary: 'oklch(0.6231 0.1880 259.8145)', 'font-sans': 'Inter, sans-serif',
        },
        dark: {
          background: 'oklch(0.2046 0 0)', foreground: 'oklch(0.9219 0 0)',
          primary: 'oklch(62.795536% 0.2576833 29.233885deg)', ring: '#cba',
          card: '#234', muted: '#345', sidebar: '#456', border: 'oklch(1 0 0 / 10%)',
        },
      },
    });
    expect(themes).toMatchObject([
      { name: 'Modern Minimal Light', type: 'light', colors: {
        'editor.background': '#FFFFFF', 'editor.foreground': '#333333',
        'button.background': '#3B82F6', focusBorder: '#3B82F6',
      } },
      { name: 'Modern Minimal Dark', type: 'dark', colors: {
        'editor.background': '#171717', 'editor.foreground': '#E5E5E5',
        'button.background': '#FF0000', focusBorder: '#CCBBAA',
        'sideBar.background': '#445566', 'activityBar.background': '#445566',
        'panel.background': '#223344', 'editorGroupHeader.tabsBackground': '#334455',
        'panel.border': '#2E2E2E',
      } },
    ]);
    for (const theme of themes) {
      for (const color of Object.values(theme.colors)) expect(color).toMatch(/^#[0-9A-F]{6}$/);
    }
  });

  it('accepts a lone legacy shadcn mode and composites transparent roles over its background', () => {
    const themes = parseTweakcn({ name: 'Ocean', cssVars: { dark: {
      background: '0 0% 0%', foreground: 'RGB(100%, 100%, 100%)',
      primary: 'hsl(-120, 100%, 50%)', ring: 'rgb(12 34 56 / 50%)',
      border: '#fff8', input: '#ff000080', muted: 'hsla(0.5turn, 100%, 50%, .5)',
    } } });
    expect(themes).toMatchObject([{ name: 'Ocean Dark', type: 'dark', colors: {
      'editor.background': '#000000', 'editor.foreground': '#FFFFFF',
      'button.background': '#0000FF', focusBorder: '#06111C',
      'panel.border': '#888888', 'input.border': '#800000',
      'sideBar.background': '#008080', 'editorGroupHeader.tabsBackground': '#008080',
    } }]);
  });

  it('uses the sole light mode for missing surfaces rather than inventing a dark variant', () => {
    expect(parseTweakcn({ name: 'Day', cssVars: { light } })).toMatchObject([{
      type: 'light', colors: { 'sideBar.background': '#FFFFFF', 'panel.background': '#FFFFFF', focusBorder: '#AABBCC' },
    }]);
  });

  it('distinguishes unrelated imports from a broken registry item and rejects partial pairs', () => {
    expect(parseTweakcn({ name: 'Editor', type: 'dark', colors: { 'editor.background': '#000000' } })).toEqual([]);
    expect(() => parseTweakcn({ type: 'registry:style' })).toThrow(/cssVars/);
    expect(() => parseTweakcn({ cssVars: { theme: {} } })).toThrow(/cssVars/);
    expect(() => parseTweakcn({ cssVars: { light, dark: { background: '#111' } } })).toThrow(/foreground/);
    expect(() => parseTweakcn({ cssVars: { light: { ...light, background: '#0000' } } })).toThrow(/opaque/);
  });

  it.each([
    'var(--brand)', 'url(javascript:alert(1))', '#abc; background: url(x)', '<script>alert(1)</script>',
    'rgb(10 20 30) !important', 'rgba(1,2,3,2)', 'rgb(0,0,256)', 'hsl(30 50% 50% / )',
    'oklch(0.6 0.2 NaN)', 'oklch(0.6 0.2 1e999)', 'oklch(30% 0 0 / var(--alpha))', null,
  ])('rejects an unsafe or malformed optional color: %s', ring => {
    expect(() => parseTweakcn({ cssVars: { light: { ...light, ring } } })).toThrow(/color/);
  });
});
