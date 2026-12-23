import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPersistedDraft, writePersistedDraft } from '../persistedDrafts';
import { openTextDraft, resetTextDrafts, setTextDraft, textDraftOf, watchTextDrafts } from './textDrafts';

const KIND = 'config-editor:soul';

function asksBeforeLeaving(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('unsaved text', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTextDrafts();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetTextDrafts();
  });

  it('is kept per agent and per kind, and is there again after a reload', () => {
    setTextDraft(KIND, 'alpha', { text: 'mine', base: 'old' });
    setTextDraft(KIND, 'bravo', { text: 'other', base: 'old' });
    resetTextDrafts();
    expect(textDraftOf(KIND, 'alpha')).toEqual({ text: 'mine', base: 'old' });
    expect(textDraftOf(KIND, 'bravo')).toEqual({ text: 'other', base: 'old' });
    expect(textDraftOf('config-editor:user', 'alpha')).toBeNull();
  });

  it('is read the way an earlier Nerve stored it', () => {
    writePersistedDraft(KIND, 'alpha', 'typed long ago');
    expect(textDraftOf(KIND, 'alpha')).toEqual({ text: 'typed long ago' });
    writePersistedDraft(KIND, 'bravo', '');
    expect(textDraftOf(KIND, 'bravo')).toEqual({ text: '' });
  });

  it('is kept for this window when the browser cannot store it', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    setTextDraft(KIND, 'alpha', { text: 'mine', base: 'old' });
    expect(textDraftOf(KIND, 'alpha')).toEqual({ text: 'mine', base: 'old' });
  });

  it('is the same object until it changes, and says when it does', () => {
    const heard = vi.fn();
    const leave = watchTextDrafts(heard);
    setTextDraft(KIND, 'alpha', { text: 'mine', base: 'old' });
    const draft = textDraftOf(KIND, 'alpha');
    setTextDraft(KIND, 'alpha', { text: 'mine', base: 'old' });
    expect(textDraftOf(KIND, 'alpha')).toBe(draft);
    expect(heard).toHaveBeenCalledTimes(1);
    leave();
  });

  it('asks before the page is left, for as long as something somebody worked on is unsaved', () => {
    writePersistedDraft(KIND, 'alpha', { text: 'from last week', base: 'old' });
    expect(textDraftOf(KIND, 'alpha')).not.toBeNull();
    expect(asksBeforeLeaving()).toBe(false);
    openTextDraft(KIND, 'alpha');
    expect(asksBeforeLeaving()).toBe(true);
    setTextDraft(KIND, 'bravo', { text: 'mine', base: 'old' });
    setTextDraft(KIND, 'alpha', null);
    expect(asksBeforeLeaving()).toBe(true);
    setTextDraft(KIND, 'bravo', null);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('does not delete what another window has typed since', () => {
    setTextDraft(KIND, 'alpha', { text: 'mine', base: 'old' });
    writePersistedDraft(KIND, 'alpha', { text: 'mine, and more over there', base: 'old' });
    setTextDraft(KIND, 'alpha', null);
    expect(readPersistedDraft(KIND, 'alpha')).toEqual({ text: 'mine, and more over there', base: 'old' });
  });
});
