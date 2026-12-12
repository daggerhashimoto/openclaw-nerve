import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearComposerDrafts, composerDraftFor, reconcileComposerDelivery, type StagedAttachment } from './composerDrafts';
import type { ChatMsg } from './types';

function file(id: string): StagedAttachment {
  return { id, file: new File(['abc'], id), origin: 'upload', mode: 'gateway_attachment', previewUrl: 'blob:' + id };
}

function row(idempotencyKey: string): ChatMsg {
  return { role: 'user', idempotencyKey, rawText: 'first', html: 'first', timestamp: new Date() };
}

describe('composer recovery', () => {
  afterEach(() => {
    clearComposerDrafts();
    vi.unstubAllGlobals();
  });

  it('restores unsent text only in its own room and clears it on sign-out', async () => {
    const draft = composerDraftFor('agent:a:main');
    draft.update({ text: 'unsent\nnotes', stagedAttachments: [file('sensitive filename')] });
    composerDraftFor('agent:b:main').update({ text: 'secret', answering: 'question', privateAnswer: true });
    composerDraftFor('agent:c:main').update({ text: 'possibly delivered', sending: true });
    composerDraftFor('agent:d:main').update({ text: 'unknown', unknown: { text: 'unknown', voice: false, sentIds: new Set(), sendKey: 'x' } });
    window.dispatchEvent(new Event('pagehide'));
    const saved = sessionStorage.getItem('nerve:chat-drafts');
    expect(saved).toContain('unsent');
    expect(saved).not.toMatch(/sensitive filename|secret|possibly delivered|unknown/);
    vi.resetModules();
    const restored = await import('./composerDrafts');
    expect(restored.composerDraftFor('agent:b:main').read().text).toBe('');
    expect(restored.composerDraftFor('agent:a:main').read()).toMatchObject({
      text: 'unsent\nnotes', stagedAttachments: [], attachmentError: expect.stringMatching(/reattach/i),
    });
    restored.composerDraftFor('agent:a:main').update({ text: 'edited' });
    window.dispatchEvent(new Event('pagehide'));
    vi.resetModules();
    const again = await import('./composerDrafts');
    const edited = again.composerDraftFor('agent:a:main');
    expect(edited.read()).toMatchObject({ text: 'edited', attachmentError: expect.stringMatching(/reattach/i) });
    edited.setAttachments([file('replacement')]);
    edited.setAttachments([]);
    window.dispatchEvent(new Event('pagehide'));
    vi.resetModules();
    const resolved = await import('./composerDrafts');
    expect(resolved.composerDraftFor('agent:a:main').read().attachmentError).toBeNull();
    resolved.clearComposerDrafts();
    expect(sessionStorage.getItem('nerve:chat-drafts')).toBeNull();
  });

  it('forgets cleared text immediately and falls back to memory when tab storage is unavailable', () => {
    const draft = composerDraftFor('room');
    draft.update({ text: 'delete me' });
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.getItem('nerve:chat-drafts')).toContain('delete me');
    draft.update({ text: '' });
    expect(sessionStorage.getItem('nerve:chat-drafts')).toBeNull();
    vi.stubGlobal('sessionStorage', { setItem: () => { throw new Error('storage blocked'); } });
    draft.update({ text: 'kept' });
    window.dispatchEvent(new Event('pagehide'));
    expect(draft.read().text).toBe('kept');
  });

  it.each(['key', 'key:user'])('uses the original id %s in the same room, retaining newer edits and files', (key) => {
    const draft = composerDraftFor('A');
    const newer = file('new');
    draft.update({
      text: 'first\n\nsecond',
      stagedAttachments: [file('old'), newer],
      unknown: { sendKey: 'key', text: 'first', sentIds: new Set(['old']), voice: false },
    });
    reconcileComposerDelivery('B', [row(key)]);
    reconcileComposerDelivery('A', [row('different:user')]);
    expect(draft.read().unknown).toBeDefined();
    reconcileComposerDelivery('A', [row(key)]);
    expect(draft.read().unknown).toBeUndefined();
    expect(draft.read().text).toBe('second');
    expect(draft.read().stagedAttachments).toEqual([newer]);
  });

  it('retains retyped text after confirmation even if the words are identical', () => {
    const draft = composerDraftFor('A');
    draft.update({ text: 'first', unknown: { sendKey: 'key', text: 'first', sentIds: new Set(), voice: false } });
    draft.update({ text: '' });
    draft.update({ text: 'first' });
    reconcileComposerDelivery('A', [row('key')]);
    expect(draft.read().text).toBe('first');
    expect(draft.read().unknown).toBeUndefined();
  });

  it('keeps unsent work and recordings while browsing and revokes previews on sign-out', () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL });
    const failed = composerDraftFor('original');
    const recording = composerDraftFor('speaking');
    const release = recording.retain();
    failed.update({ text: 'unsent', attachmentError: 'refused', stagedAttachments: [file('old')] });
    for (let i = 0; i < 25; i++) composerDraftFor('read-' + i);
    expect(failed.read().text).toBe('unsent');
    for (let i = 0; i < 12; i++) composerDraftFor('active-' + i).update({ text: 'draft' });
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(composerDraftFor('original')).toBe(failed);
    expect(composerDraftFor('speaking')).toBe(recording);
    release();
    const pending = composerDraftFor('active-1');
    pending.update({ stagedAttachments: [file('new')], sending: true });
    clearComposerDrafts();
    pending.update({ text: 'late reply' });
    pending.setAttachments([file('late')]);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:old');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:new');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:late');
    expect(pending.read().text).toBe('');
    expect(composerDraftFor('active-1').read()).toMatchObject({ text: '', stagedAttachments: [], sending: false });
  });
});
