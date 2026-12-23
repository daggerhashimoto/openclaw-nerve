import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MOTION, isStill, motionMs, useStill } from './motion';

const css = readFileSync(resolve(process.cwd(), 'src/styles/motion.css'), 'utf8');

describe('motion', () => {
  afterEach(() => document.documentElement.removeAttribute('data-performance'));

  it('has the same times as the stylesheet', () => {
    for (const [name, ms] of Object.entries(MOTION)) {
      const value = css.match(new RegExp(`--motion-${name}: ([\\d.]+)(ms|s);`));
      expect(value, name).not.toBeNull();
      expect(Number(value![1]) * (value![2] === 's' ? 1000 : 1), name).toBe(ms);
    }
  });

  it('stands still in performance mode, at once', async () => {
    const { result } = renderHook(() => useStill());
    expect(result.current).toBe(false);
    expect(motionMs('page')).toBe(200);
    document.documentElement.setAttribute('data-performance', 'on');
    expect(isStill()).toBe(true);
    expect(motionMs('page')).toBe(0);
    await waitFor(() => expect(result.current).toBe(true));
  });

  it.each([
    ['reduced motion', '@media (prefers-reduced-motion: reduce) {', ''],
    ['performance mode', '', 'html[data-performance="on"]'],
  ])('stops what repeats and makes the rest instant under %s', (_name, media, prefix) => {
    const rules = media ? css.slice(css.indexOf(media), css.indexOf('html[data-performance="on"]')) : css.slice(css.indexOf(prefix));
    expect(rules).toMatch(/transition-duration: 0\.001s !important;/);
    expect(rules).toMatch(/animation-iteration-count: 1 !important;/);
    for (const repeating of ['.diamond-pulse', '.arriving', '.animate-spin']) expect(rules).toContain(repeating);
  });
});
