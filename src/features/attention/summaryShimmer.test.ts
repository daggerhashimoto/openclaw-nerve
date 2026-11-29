import { describe, expect, it } from 'vitest';
import { gistShimmerWidth, summaryAwaited } from './summaryShimmer';

describe('summaryAwaited', () => {
  it('waits on a summary that was asked for and has no text yet', () => {
    expect(summaryAwaited(undefined, true)).toBe(true);
    expect(summaryAwaited({ status: 'pending' }, true)).toBe(true);
  });

  it('never waits on text already shown, an error, an empty thread or a summary nobody asked for', () => {
    expect(summaryAwaited({ status: 'pending', text: 'Earlier summary.' }, true)).toBe(false);
    expect(summaryAwaited({ status: 'ready', text: 'Done.' }, true)).toBe(false);
    expect(summaryAwaited({ status: 'error' }, true)).toBe(false);
    expect(summaryAwaited({ status: 'empty' }, true)).toBe(false);
    expect(summaryAwaited(undefined, false)).toBe(false);
  });
});

describe('gistShimmerWidth', () => {
  it('gives each chat a steady width, so a list of placeholders reads like text', () => {
    expect(gistShimmerWidth('agent:forge:main')).toBe(gistShimmerWidth('agent:forge:main'));
    const widths = new Set(['agent:a:main', 'agent:b:main', 'agent:c:main', 'agent:d:main', 'agent:e:main'].map(gistShimmerWidth));
    expect(widths.size).toBeGreaterThan(1);
  });
});
