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

  it('keeps unsent work while browsing and revokes previews on eviction and sign-out', () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL });
    const failed = composerDraftFor('original');
    failed.update({ text: 'unsent', attachmentError: 'refused', stagedAttachments: [file('old')] });
    for (let i = 0; i < 25; i++) composerDraftFor('read-' + i);
    expect(failed.read().text).toBe('unsent');
    for (let i = 0; i < 12; i++) composerDraftFor('active-' + i).update({ text: 'draft' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:old');
    const pending = composerDraftFor('active-1');
    pending.update({ stagedAttachments: [file('new')], sending: true });
    clearComposerDrafts();
    pending.update({ text: 'late reply' });
    pending.setAttachments([file('late')]);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:new');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:late');
    expect(pending.read().text).toBe('');
    expect(composerDraftFor('active-1').read()).toMatchObject({ text: '', stagedAttachments: [], sending: false });
  });
});
