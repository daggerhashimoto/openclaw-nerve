import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearComposerDrafts, composerDraftFor, noteSendKey, reconcileComposerDelivery, type StagedAttachment } from './composerDrafts';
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
    composerDraftFor('agent:b:main').update({ text: 'an answer', answering: 'question' });
    window.dispatchEvent(new Event('pagehide'));
    const saved = sessionStorage.getItem('nerve:chat-drafts');
    expect(saved).toContain('unsent');
    expect(saved).not.toMatch(/sensitive filename|an answer/);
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

  it('keeps a message that is on its way over a reload, and says that nobody knows whether it arrived', async () => {
    const draft = composerDraftFor('agent:a:main');
    draft.update({ text: '', sending: true, outgoing: { text: 'on its way', hadFiles: false } });
    noteSendKey('agent:a:main', 'key-1');
    draft.update({ text: 'typed since' });
    // Nothing tells the page to save: it is there already
    vi.resetModules();
    const after = await import('./composerDrafts');
    const restored = after.composerDraftFor('agent:a:main');
    expect(restored.read()).toMatchObject({ text: 'on its way\n\ntyped since', sending: false, unknown: { sendKey: 'key-1', text: 'on its way' } });
    after.reconcileComposerDelivery('agent:a:main', [row('key-1:user')]);
    expect(restored.read()).toMatchObject({ text: 'typed since', unknown: undefined });
    after.clearComposerDrafts();
  });

  it('restores staged replies and removes only the acknowledged reply after a reload', async () => {
    const reply = { sender: 'Ada', excerpt: 'Original message' };
    composerDraftFor('room').update({ reply });
    const sending = composerDraftFor('other');
    sending.update({ sending: true, outgoing: { text: 'response', reply, hadFiles: false } });
    noteSendKey('other', 'sent');
    sending.update({ text: 'next draft' });
    // A fresh module reads tab storage instead of the live drafts, just like a reload.
    vi.resetModules();
    const after = await import('./composerDrafts');
    const restored = after.composerDraftFor('other');
    expect(restored.read()).toMatchObject({ reply, text: 'response\n\nnext draft' });
    after.reconcileComposerDelivery('other', [row('sent:user')]);
    expect(restored.read()).toMatchObject({ text: 'next draft', reply: undefined });
    expect(after.composerDraftFor('room').read()).toMatchObject({ reply, text: '' });
    after.clearComposerDrafts();
  });

  it('brings a message back as an ordinary draft when it had not gone out yet, or was refused', async () => {
    const waits = composerDraftFor('agent:a:main');
    waits.update({ text: '', sending: true, outgoing: { text: 'behind a Deny', hadFiles: true } });
    const refused = composerDraftFor('agent:b:main');
    refused.update({ text: '', sending: true, outgoing: { text: 'refused', hadFiles: false } });
    refused.update({ text: 'refused' });
    refused.update({ sending: false, outgoing: undefined });
    const taken = composerDraftFor('agent:c:main');
    taken.update({ text: '', sending: true, outgoing: { text: 'taken', hadFiles: false } });
    taken.update({ sending: false, outgoing: undefined });
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.getItem('nerve:chat-drafts')).not.toContain('taken');
    vi.resetModules();
    const after = await import('./composerDrafts');
    expect(after.composerDraftFor('agent:a:main').read()).toMatchObject({ text: 'behind a Deny', attachmentError: expect.stringMatching(/reattach/i) });
    expect(after.composerDraftFor('agent:a:main').read().unknown).toBeUndefined();
    expect(after.composerDraftFor('agent:b:main').read().text).toBe('refused');
    expect(after.composerDraftFor('agent:b:main').read().unknown).toBeUndefined();
    after.clearComposerDrafts();
  });

  it('learns from the messages that wait for a reply that one has arrived', () => {
    const draft = composerDraftFor('A');
    draft.update({ text: 'first', unknown: { sendKey: 'key', text: 'first', sentIds: new Set(), voice: false } });
    reconcileComposerDelivery('A', [], [undefined, 'other']);
    expect(draft.read().unknown).toBeDefined();
    reconcileComposerDelivery('A', [], ['key']);
    expect(draft.read()).toMatchObject({ text: '', unknown: undefined });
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
