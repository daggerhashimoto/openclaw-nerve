import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_HUES, PICKS_KEY, ROSTER_KEY, planHues, resetAgentHues, setAgentHue, setAgentRoster, shadeFor, useAgentHues } from './agentColors';

const [mint, lilac, aqua, rose] = AGENT_HUES.map((hue) => hue.hex);
const OPERATOR = '#FFA567';

function hueAngle(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return (h + 360) % 360;
}

function apart(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

afterEach(() => {
  resetAgentHues();
  localStorage.clear();
});

describe('the palette', () => {
  it('never holds the operator cantaloupe or a live blue, and every hue stands apart', () => {
    const hexes = AGENT_HUES.map((hue) => hue.hex.toUpperCase());
    expect(hexes).not.toContain(OPERATOR);
    const angles = AGENT_HUES.map((hue) => hueAngle(hue.hex));
    // Electric Blue, Workbench Cobalt (night and paper), Signal Red, Cantaloupe.
    const reserved = ['#3D7EFF', '#3462F2', '#1348DC', '#FF5A5A', '#FFA567'].map(hueAngle);
    const orchid = hueAngle(AGENT_HUES.find((hue) => hue.name === 'Orchid')!.hex);
    for (const angle of angles.filter((angle) => angle !== orchid)) expect(apart(orchid, angle)).toBeGreaterThanOrEqual(40);
    for (const angle of reserved) expect(apart(orchid, angle)).toBeGreaterThanOrEqual(60);
    // Orchid replaced Lemon, the warm hue 23 degrees from Cantaloupe.
    expect(AGENT_HUES.map((hue) => hue.name)).not.toContain('Lemon');
  });
});

describe('planHues', () => {
  it('is a pure function of the sorted roster, whatever order it came in', () => {
    const a = planHues(['main', 'linus', 'tuna']);
    const b = planHues(['tuna', 'main', 'linus']);
    expect(a).toEqual(b);
    expect(a).toEqual({ linus: mint, main: lilac, tuna: aqua });
  });

  it('gives up to six agents six different hues and then reuses the least used', () => {
    const plan = planHues(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(new Set(Object.values(plan)).size).toBe(AGENT_HUES.length);
    expect(plan.g).toBe(mint);
  });

  it('lays explicit picks over the plan without moving anyone else', () => {
    const plan = planHues(['kim', 'linus', 'tuna'], { kim: rose });
    expect(plan).toEqual({ kim: rose, linus: lilac, tuna: aqua });
  });

  it('plans ids outside the roster after it, so they never move a listed agent', () => {
    const plan = planHues(['kim', 'linus'], {}, ['zed', 'aaron']);
    expect(plan.kim).toBe(mint);
    expect(plan.linus).toBe(lilac);
    expect(plan.aaron).toBe(aqua);
    expect(plan.zed).toBe(rose);
  });

  it('never gives an agent cantaloupe, even when a stale pick asks for it', () => {
    const plan = planHues(['main'], { main: OPERATOR });
    expect(plan.main).toBe(mint);
  });
});

describe('useAgentHues', () => {
  it('keeps hues available when even accessing browser storage throws', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Storage is disabled', 'SecurityError'); },
    });
    try {
      vi.resetModules();
      const fresh = await import('./agentColors');
      fresh.setAgentRoster(['kim', 'linus']);
      fresh.setAgentHue('kim', rose);
      const { result, unmount } = renderHook(() => fresh.useAgentHues(['kim']));
      expect(result.current.hueFor('kim')).toBe(rose);
      unmount();
      fresh.resetAgentHues();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', original);
    }
  });

  it('shows the same hues in every view once the roster is known, whichever ids a view passes', () => {
    act(() => setAgentRoster(['tuna', 'kim', 'linus']));
    const one = renderHook(() => useAgentHues(['linus']));
    const two = renderHook(() => useAgentHues(['tuna', 'kim']));
    expect(one.result.current.hueFor('kim')).toBe(mint);
    expect(two.result.current.hueFor('kim')).toBe(mint);
    expect(one.result.current.hueFor('linus')).toBe(lilac);
    expect(two.result.current.hueFor('tuna')).toBe(aqua);
    expect(JSON.parse(localStorage.getItem(ROSTER_KEY) ?? '[]')).toEqual(['kim', 'linus', 'tuna']);
  });

  it('stores only explicit picks, under the new key, and a pick wins', () => {
    act(() => setAgentRoster(['kim', 'linus']));
    const { result } = renderHook(() => useAgentHues(['kim', 'linus']));
    act(() => setAgentHue('linus', rose));
    expect(result.current.hueFor('linus')).toBe(rose);
    expect(result.current.hueFor('kim')).toBe(mint);
    expect(JSON.parse(localStorage.getItem(PICKS_KEY) ?? '{}')).toEqual({ linus: rose });
  });

  it('ignores the old automatic assignments a browser remembered', async () => {
    localStorage.setItem('nerve:agent-colors', JSON.stringify({ kim: rose, linus: mint }));
    vi.resetModules();
    const fresh = await import('./agentColors');
    fresh.setAgentRoster(['kim', 'linus']);
    const { result } = renderHook(() => fresh.useAgentHues(['kim', 'linus']));
    expect(result.current.hueFor('kim')).toBe(mint);
    expect(result.current.hueFor('linus')).toBe(lilac);
    fresh.resetAgentHues();
  });

  it('a reload paints from the remembered roster before the gateway answers', async () => {
    localStorage.setItem(ROSTER_KEY, JSON.stringify(['kim', 'linus', 'tuna']));
    vi.resetModules();
    const fresh = await import('./agentColors');
    const { result } = renderHook(() => fresh.useAgentHues(['tuna']));
    expect(result.current.hueFor('tuna')).toBe(aqua);
    fresh.resetAgentHues();
  });
});

describe('shadeFor', () => {
  it('keeps the root hue and lightens children by depth', () => {
    expect(shadeFor(mint, 0)).toBe(mint);
    expect(shadeFor(mint, 1)).toContain('62%');
    expect(shadeFor(mint, 2)).toContain('44%');
  });
});
