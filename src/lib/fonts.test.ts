import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_FONT, applyFont, fonts, loadPlexFonts } from './fonts';

function stylesheetHrefs(): string[] {
  return Array.from(document.head.querySelectorAll('link[rel="stylesheet"]')).map((link) => link.getAttribute('href') ?? '');
}

describe('applyFont', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('style');
  });

  it('labels the default option as the system face and keeps its stored id', () => {
    expect(DEFAULT_FONT).toBe('atkinson-hyperlegible');
    expect(fonts[DEFAULT_FONT].label).toBe('System default');
  });

  it('leaves the faces to CSS for the default', () => {
    const root = document.documentElement;
    root.style.setProperty('--font-sans', 'stale');
    root.style.setProperty('--font-mono', 'stale');

    applyFont('atkinson-hyperlegible');

    expect(root.style.getPropertyValue('--font-sans')).toBe('');
    expect(root.style.getPropertyValue('--font-mono')).toBe('');
  });

  it('sets an explicit pick inline for text and headings, and leaves monospace to CSS', () => {
    const root = document.documentElement;

    applyFont('space-grotesk');

    expect(root.style.getPropertyValue('--font-sans')).toBe(fonts['space-grotesk'].family);
    expect(root.style.getPropertyValue('--font-heading')).toBe(fonts['space-grotesk'].family);
    expect(root.style.getPropertyValue('--font-mono')).toBe('');
    expect(stylesheetHrefs().some((href) => href.includes('family=Space+Grotesk'))).toBe(true);
  });

  it('clears an explicit pick when switching back to the default', () => {
    const root = document.documentElement;

    applyFont('instrument-sans');
    applyFont('atkinson-hyperlegible');

    expect(root.style.getPropertyValue('--font-sans')).toBe('');
    expect(root.style.getPropertyValue('--font-heading')).toBe('');
  });

  it("takes the system tracking away from a face of somebody's own, and brings it back", () => {
    const root = document.documentElement;

    applyFont('atkinson-next');
    expect(root.style.getPropertyValue('--track-text')).toBe('0em');
    expect(root.style.getPropertyValue('--track-reading')).toBe('0em');

    applyFont(DEFAULT_FONT);
    expect(root.style.getPropertyValue('--track-text')).toBe('');
    expect(root.style.getPropertyValue('--track-reading')).toBe('');
  });
});

describe('Google Fonts', () => {
  it('loads Plex Mono once', () => {
    loadPlexFonts();
    loadPlexFonts();
    const plex = stylesheetHrefs().filter((href) => href.includes('IBM+Plex'));
    expect(plex).toHaveLength(1);
    expect(plex[0]).toMatch(/IBM\+Plex\+Mono/);
    expect(plex[0]).not.toMatch(/Serif/);
  });

  it('requests regular, medium and semibold for every named face', () => {
    for (const font of Object.values(fonts)) {
      if (font.name === DEFAULT_FONT) continue;
      const uprightOnly = font.name === 'space-grotesk' || font.name === 'fira-code';
      expect(font.googleFontsUrl).toContain(uprightOnly ? ':wght@400;500;600&' : ':ital,wght@0,400;0,500;0,600;1,400&');
    }
  });
});
