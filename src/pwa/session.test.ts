import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearLocalSensitiveState, clearServiceWorkerCaches } from './session';

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('clearLocalSensitiveState', () => {
  it('removes input history and workspace drafts but keeps device preferences', () => {
    localStorage.setItem('nerve-input-history', JSON.stringify(['hello']));
    localStorage.setItem('nerve:workspace:main:draft:chat', JSON.stringify({ text: 'secret' }));
    localStorage.setItem('nerve:workspace:main:config-selected', 'SOUL.md');
    localStorage.setItem('oc-theme', 'nerve-dark');
    localStorage.setItem('nerve:agent-colors', '{}');

    const removed = clearLocalSensitiveState();

    expect(removed.sort()).toEqual([
      'nerve-input-history',
      'nerve:workspace:main:config-selected',
      'nerve:workspace:main:draft:chat',
    ]);
    expect(localStorage.getItem('nerve-input-history')).toBeNull();
    expect(localStorage.getItem('nerve:workspace:main:draft:chat')).toBeNull();
    expect(localStorage.getItem('oc-theme')).toBe('nerve-dark');
    expect(localStorage.getItem('nerve:agent-colors')).toBe('{}');
  });
});

describe('clearServiceWorkerCaches', () => {
  it('deletes every cache on the origin', async () => {
    const deleted: string[] = [];
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['workbox-precache-v2', 'nerve-fonts']),
      delete: vi.fn(async (name: string) => {
        deleted.push(name);
        return true;
      }),
    });

    await expect(clearServiceWorkerCaches()).resolves.toEqual([
      'workbox-precache-v2',
      'nerve-fonts',
    ]);
    expect(deleted).toEqual(['workbox-precache-v2', 'nerve-fonts']);
  });
});
