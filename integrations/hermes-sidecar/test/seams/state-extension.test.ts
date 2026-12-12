/**
 * Extension tables (SidecarState.extension): a group's own persistent key → value table.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/log.js';
import { SidecarState } from '../../src/state/store.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('ext');
});
afterEach(async () => {
  await removeDir(dir);
});

interface ModelChoice { provider: string; model: string }
const parseChoice = (value: unknown): ModelChoice | null => {
  const v = value as Partial<ModelChoice> | null;
  return v && typeof v.provider === 'string' && typeof v.model === 'string' ? { provider: v.provider, model: v.model } : null;
};

describe('SidecarState.extension', () => {
  it('keeps an owner\'s table across a restart, checking what it reads back', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger });
    const models = state.extension<ModelChoice>('seam-test-models', { parse: parseChoice });
    models.set('agent:hermes:main', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
    models.set('agent:hermes:direct:x', { provider: 'opencode-go', model: 'glm-5.3' });
    state.extension<number>('seam-test-cursors').set('agent:hermes:main', 42);
    await state.close();

    const again = await SidecarState.open(dir, { log: silentLogger });
    const back = again.extension<ModelChoice>('seam-test-models', { parse: parseChoice });
    expect(back.get('agent:hermes:main')).toEqual({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
    expect(back.keys()).toEqual(['agent:hermes:main', 'agent:hermes:direct:x']);
    back.delete('agent:hermes:direct:x');
    expect(back.size).toBe(1);
    // A table not opened in this process is kept as it was
    await again.close();
    const third = await SidecarState.open(dir, { log: silentLogger });
    expect(third.extension<number>('seam-test-cursors').get('agent:hermes:main')).toBe(42);
    expect(third.extension<ModelChoice>('seam-test-models', { parse: parseChoice }).entries()).toEqual([['agent:hermes:main', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }]]);
    await third.close();
  });

  it('drops values that do not check out, and keeps every table bounded', async () => {
    const state = await SidecarState.open(dir, { log: silentLogger });
    state.extension<unknown>('seam-test-models').set('bad', { provider: 3 });
    await state.close();
    const again = await SidecarState.open(dir, { log: silentLogger });
    expect(again.extension<ModelChoice>('seam-test-models', { parse: parseChoice }).get('bad')).toBeNull();
    const small = again.extension<number>('seam-test-cursors', { maxEntries: 2 });
    small.set('a', 1);
    small.set('b', 2);
    small.set('a', 3);
    small.set('c', 4);
    expect(small.entries()).toEqual([['a', 3], ['c', 4]]);
    small.clear();
    expect(small.size).toBe(0);
    expect(() => again.extension('Bad Owner')).toThrow(/owner/);
    await again.close();
  });
});
