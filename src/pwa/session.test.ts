import { afterEach, describe, expect, it, vi } from 'vitest';
import { composerDraftFor } from '@/features/chat/composerDrafts';
import {
  clearClientSessionState,
  clearLocalSensitiveState,
  clearServiceWorkerCaches,
} from './session';

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('clearLocalSensitiveState', () => {
  it('removes input history and workspace drafts but keeps device preferences', () => {
    localStorage.setItem('nerve-input-history', JSON.stringify(['hello']));
    localStorage.setItem('nerve:better:agent:main:main', JSON.stringify({ improved: 'secret rewrite' }));
    localStorage.setItem('nerve:workspace:main:draft:chat', JSON.stringify({ text: 'secret' }));
    localStorage.setItem('nerve:workspace:main:config-selected', 'SOUL.md');
    localStorage.setItem('nerve:scratchpad:draft', 'secret note');
    localStorage.setItem('oc-theme', 'nerve-dark');
    localStorage.setItem('nerve:agent-colors', '{}');
    localStorage.setItem('nerve:workspace:kanban-visible', 'true');

    const removed = clearLocalSensitiveState();

    expect(removed.sort()).toEqual([
      'nerve-input-history',
      'nerve:better:agent:main:main',
      'nerve:scratchpad:draft',
      'nerve:workspace:main:config-selected',
      'nerve:workspace:main:draft:chat',
    ]);
    expect(localStorage.getItem('nerve-input-history')).toBeNull();
    expect(localStorage.getItem('nerve:better:agent:main:main')).toBeNull();
    expect(localStorage.getItem('nerve:workspace:main:draft:chat')).toBeNull();
    expect(localStorage.getItem('oc-theme')).toBe('nerve-dark');
    expect(localStorage.getItem('nerve:agent-colors')).toBe('{}');
    expect(localStorage.getItem('nerve:workspace:kanban-visible')).toBe('true');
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

describe('clearClientSessionState', () => {
  it('disposes draft text, files and preview URLs before another operator signs in', async () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL });
    const room = 'agent:ops:main';
    const draft = composerDraftFor(room);
    draft.update({ text: 'private', stagedAttachments: [{
      id: 'photo', file: new File(['text'], 'file.txt'), previewUrl: 'blob:private', origin: 'upload', mode: 'inline',
    }] });
    await clearClientSessionState();
    draft.update({ text: 'late callback' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:private');
    expect(composerDraftFor(room).read()).toMatchObject({ text: '', stagedAttachments: [] });
    expect(draft.read().text).toBe('');
  });

  it('sweeps drafts written while the caches were being deleted', async () => {
    localStorage.setItem('nerve:workspace:main:draft:chat', 'before');
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['workbox-precache-v2']),
      delete: vi.fn(async () => {
        // A component can flush its final draft during teardown.
        localStorage.setItem('nerve:workspace:main:draft:memory', 'typed meanwhile');
        return true;
      }),
    });

    await clearClientSessionState();

    expect(localStorage.getItem('nerve:workspace:main:draft:chat')).toBeNull();
    expect(localStorage.getItem('nerve:workspace:main:draft:memory')).toBeNull();
  });

  it('still clears text and exits if Cache Storage never answers', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('nerve-input-history', 'private');
      vi.stubGlobal('caches', { keys: () => new Promise(() => {}) });
      const done = clearClientSessionState();
      expect(localStorage.getItem('nerve-input-history')).toBeNull();
      await vi.advanceTimersByTimeAsync(3000);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still signs out when the Cache API fails', async () => {
    localStorage.setItem('nerve-input-history', '["x"]');
    vi.stubGlobal('caches', { keys: vi.fn().mockRejectedValue(new Error('denied')) });

    await expect(clearClientSessionState()).resolves.toBeUndefined();
    expect(localStorage.getItem('nerve-input-history')).toBeNull();
  });
});
