/** Tests for what the operator does with the scratchpad: capture, find, change, and never lose the place. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import { createBackNavigator } from '@/pwa/backNavigation';
import { createTestServer, makeNote } from '@/test/scratchpad-server';
import { notesStore, ScratchpadButton, ScratchpadCapture, ScratchpadPad, useScratchpad } from '.';
import type { OutboxNote } from './types';

const device = vi.hoisted(() => ({ stored: new Map<string, OutboxNote>(), broken: false }));
vi.mock('./outbox', () => ({
  deviceOutbox: {
    all: async () => {
      if (device.broken) throw new Error('blocked');
      return [...device.stored.values()];
    },
    put: async (note: OutboxNote) => {
      if (device.broken) throw new Error('blocked');
      device.stored.set(note.id, note);
    },
    markRefused: async (id: string) => {
      if (device.broken) throw new Error('blocked');
      const entry = device.stored.get(id);
      if (!entry) return false;
      device.stored.set(id, { ...entry, refused: true });
      return true;
    },
    remove: async (id: string) => { device.stored.delete(id); },
  },
}));

const voice = vi.hoisted(() => ({
  state: 'idle',
  hear: (() => {}) as (text: string) => void,
  startRecording: vi.fn(),
  stopAndTranscribe: vi.fn(),
  discardRecording: vi.fn(),
}));
vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: (onTranscription: (text: string) => void) => {
    voice.hear = onTranscription;
    return { ...voice, voiceState: voice.state, isStarting: false, interimTranscript: '', error: null };
  },
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ sttProvider: 'local', sttInputMode: 'hybrid' }),
}));

function Shell({ palette = false, onStageNote }: { palette?: boolean; onStageNote?: (id: string, sessionKey?: string) => Promise<boolean> }) {
  const scratchpad = useScratchpad();
  return (
    <>
      <textarea aria-label="Composer" />
      {palette && (
        <div role="dialog" aria-label="Command palette">
          <button onClick={scratchpad.commands.find((command) => command.id === 'open-notes')!.action}>Open notes</button>
        </div>
      )}
      <button type="button" onClick={scratchpad.toggleCapture}>Shortcut</button>
      <ScratchpadButton scratchpad={scratchpad} />
      <ScratchpadPad scratchpad={scratchpad} columns={608} onStageNote={onStageNote} recipients={[{ sessionKey: 'agent:atlas:main', name: 'Atlas' }]} />
      <ScratchpadCapture scratchpad={scratchpad} agentName="Kim" />
    </>
  );
}

describe('scratchpad', () => {
  let server: ReturnType<typeof createTestServer>;

  beforeEach(() => {
    localStorage.clear();
    device.stored.clear();
    device.broken = false;
    voice.state = 'idle';
    vi.clearAllMocks();
    server = createTestServer();
    vi.stubGlobal('fetch', server.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const composer = () => screen.getByLabelText('Composer');
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
  const enter = (init = {}) => fireEvent.keyDown(field(), { key: 'Enter', ...init });

  /** The shortcut itself does not move focus, so the composer still has it when the box opens. */
  function openCapture() {
    composer().focus();
    fireEvent.click(screen.getByText('Shortcut'));
  }

  async function openPad() {
    composer().focus();
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    return screen.findByRole('complementary', { name: 'Notes' });
  }

  const rows = (pad: HTMLElement) => within(pad).queryAllByRole('listitem').filter((row) => row.dataset.noteRow);

  it('retries the pad import after the first download fails', async () => {
    vi.doMock('./Pad', () => { throw new Error('Download failed'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<Shell />);
      fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
      await screen.findByText('Notes crashed');
    } finally {
      vi.doUnmock('./Pad');
      errors.mockRestore();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('searchbox', { name: 'Search notes' })).toBeInTheDocument();
  });

  describe('capture', () => {
    it('takes a thought and gives the place back', async () => {
      render(<Shell />);
      openCapture();
      expect(field()).toHaveFocus();
      type('Buy milk');
      enter();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByText('Note saved.')).toBeInTheDocument();
      await waitFor(() => expect(server.notes.map((note) => note.text)).toEqual(['Buy milk']));
      await waitFor(() => expect(composer()).toHaveFocus());
      expect(Object.keys(server.sent('POST')[0].body).sort()).toEqual(['createdAt', 'id', 'text']);

      openCapture();
      expect(field()).toHaveValue('');
    });

    it('saves on Enter only: not on Shift+Enter, while composing, or with nothing written', async () => {
      render(<Shell />);
      openCapture();
      enter();
      type('  ');
      enter();
      type('ni');
      enter({ shiftKey: true });
      enter({ isComposing: true });
      await act(async () => {});
      expect(field()).toBeInTheDocument();
      expect(server.sent('POST')).toEqual([]);
    });

    it('keeps unsaved text through Escape, the shortcut and a reload', async () => {
      const page = render(<Shell />);
      openCapture();
      type('Half a thought');
      fireEvent.keyDown(field(), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      openCapture();
      expect(field()).toHaveValue('Half a thought');
      fireEvent.click(screen.getByText('Shortcut'));
      expect(screen.queryByRole('dialog')).toBeNull();

      page.unmount();
      render(<Shell />);
      openCapture();
      expect(field()).toHaveValue('Half a thought');
    });

    it('says a note is waiting when Nerve is out of reach', async () => {
      server.online = false;
      render(<Shell />);
      openCapture();
      type('On the ferry');
      enter();
      expect(await screen.findByText('Saved on this device. It is sent when Nerve answers.')).toBeInTheDocument();
      const pad = await openPad();
      expect(within(pad).getByText(/not sent yet/)).toBeInTheDocument();
      expect(within(pad).getByText('Your notes did not load')).toBeInTheDocument();

      server.online = true;
      act(() => notesStore.handleReconnect());
      await waitFor(() => expect(within(pad).queryByText(/not sent yet/)).toBeNull());
      expect(rows(pad)).toHaveLength(1);
      expect(server.notes).toHaveLength(1);
    });

    it('stays open with the text when neither the device nor the server could keep it', async () => {
      device.broken = true;
      server.online = false;
      render(<Shell />);
      openCapture();
      type('Precious');
      enter();
      expect(await screen.findByRole('alert')).toHaveTextContent('The note was not saved');
      expect(field()).toHaveValue('Precious');
      server.online = true;
      enter();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(server.notes).toHaveLength(1);
    });

    it('shows how far over the limit a note is instead of cutting it', () => {
      render(<Shell />);
      openCapture();
      type('x'.repeat(20_001));
      expect(screen.getByRole('alert')).toHaveTextContent('20,001 of 20,000 characters');
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(field().value).toHaveLength(20_001);
    });

    it('puts dictated words in the field and saves nothing by itself', async () => {
      render(<Shell />);
      openCapture();
      type('Call');
      act(() => voice.hear('the plumber'));
      expect(field()).toHaveValue('Call the plumber');
      expect(server.sent('POST')).toEqual([]);
    });

    it('ends a recording with Enter and drops it with Escape, keeping the box open', () => {
      voice.state = 'recording';
      render(<Shell />);
      openCapture();
      type('Call');
      enter();
      expect(voice.stopAndTranscribe).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(field(), { key: 'Escape' });
      expect(voice.discardRecording).toHaveBeenCalledTimes(1);
      expect(field()).toHaveValue('Call');
      expect(device.stored.size).toBe(0);
    });

    it('owns Escape above a confirmation during composition, dictation and dismissal', async () => {
      const cancel = vi.fn();
      render(<ConfirmDialog open title="Delete?" message="Really?" onCancel={cancel} onConfirm={vi.fn()} />);
      voice.state = 'recording';
      const page = render(<Shell />);
      openCapture();
      await act(async () => {});
      // Not prevented: the input method still gets the key.
      expect(fireEvent.keyDown(field(), { key: 'Escape', isComposing: true })).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      expect(voice.discardRecording).not.toHaveBeenCalled();
      fireEvent.keyDown(field(), { key: 'Escape' });
      expect(voice.discardRecording).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
      voice.state = 'idle';
      page.rerender(<Shell />);
      fireEvent.keyDown(field(), { key: 'Escape' });
      expect(screen.queryByLabelText('Note')).toBeNull();
      expect(cancel).not.toHaveBeenCalled();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(cancel).toHaveBeenCalledOnce();
    });

    it.each(['All notes', 'Close', 'Shortcut', 'Android back'])('keeps the box open during dictation on %s', async (action) => {
      const back = createBackNavigator(window);
      if (action === 'Android back') back.attach();
      try {
        const shell = () => <BackNavigationContext.Provider value={back}><Shell /></BackNavigationContext.Provider>;
        voice.state = 'recording';
        const page = render(shell());
        openCapture();
        type('Call');
        await act(async () => {});
        const leave = () => {
          if (action === 'Android back') fireEvent.popState(window);
          else if (action === 'Shortcut') fireEvent.click(screen.getByText('Shortcut'));
          else fireEvent.click(screen.getByRole('button', { name: action }));
        };
        leave();
        expect(voice.discardRecording).toHaveBeenCalledTimes(1);
        expect(field()).toHaveValue('Call');
        voice.state = 'transcribing';
        page.rerender(shell());
        leave();
        expect(voice.discardRecording).toHaveBeenCalledTimes(2);
        expect(field()).toHaveValue('Call');
        voice.state = 'idle';
        page.rerender(shell());
        await act(async () => leave());
        expect(screen.queryByLabelText('Note')).toBeNull();
      } finally {
        back.detach();
      }
    });

    it('leads to all notes', async () => {
      render(<Shell />);
      openCapture();
      fireEvent.click(screen.getByRole('button', { name: 'All notes' }));
      const pad = await screen.findByRole('complementary', { name: 'Notes' });
      await waitFor(() => expect(within(pad).getByRole('searchbox')).toHaveFocus());
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.keyDown(within(pad).getByRole('searchbox'), { key: 'Escape' });
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(composer()).toHaveFocus();
    });
  });

  describe('pad', () => {
    it('stages a saved note in the current chat', async () => {
      const note = makeNote({ text: 'A saved note' });
      server.reset([note]);
      const stage = vi.fn(async () => true);
      render(<Shell onStageNote={stage} />);
      const pad = await openPad();
      fireEvent.click(await within(pad).findByRole('button', { name: 'Attach as context' }));
      expect(stage).toHaveBeenCalledExactlyOnceWith(note.id, undefined);
      await waitFor(() => expect(pad).not.toBeInTheDocument());
      expect(server.sent('POST')).toEqual([]);
    });

    it('waits for an explicit recipient choice and keeps the note open if staging fails', async () => {
      const note = makeNote({ text: 'A saved note' });
      server.reset([note]);
      const stage = vi.fn(async () => { throw new Error('This chat is waiting for an answer.'); });
      render(<Shell onStageNote={stage} />);
      const pad = await openPad();
      const send = await within(pad).findByRole('button', { name: 'Send to agent' });
      fireEvent.keyDown(send, { key: 'Enter' });
      const recipient = await screen.findByRole('menuitemradio', { name: 'Atlas' });
      expect(stage).not.toHaveBeenCalled();
      fireEvent.click(recipient);
      expect(await within(pad).findByRole('alert')).toHaveTextContent('This chat is waiting for an answer.');
      expect(stage).toHaveBeenCalledExactlyOnceWith(note.id, 'agent:atlas:main');
      expect(server.sent('POST')).toEqual([]);
    });

    it('offers no chat actions for a note that is being edited', async () => {
      server.reset([makeNote({ text: 'A saved note' })]);
      const stage = vi.fn(async () => true);
      render(<Shell onStageNote={stage} />);
      const pad = await openPad();
      fireEvent.click(await within(pad).findByRole('button', { name: 'Edit' }));
      expect(within(pad).queryByRole('button', { name: 'Attach as context' })).toBeNull();
      expect(within(pad).queryByRole('button', { name: 'Send to agent' })).toBeNull();
      expect(stage).not.toHaveBeenCalled();
    });

    it('lists, finds and archives notes, and restores them', async () => {
      server.reset([makeNote({ text: 'Old' }), makeNote({ text: 'New' }), makeNote({ text: 'Top', pinned: true, createdAt: 0 })]);
      render(<Shell />);
      const pad = await openPad();
      await waitFor(() => expect(rows(pad).map((row) => row.querySelector('p')!.textContent)).toEqual(['Top', 'New', 'Old']));

      fireEvent.change(within(pad).getByRole('searchbox'), { target: { value: 'ol' } });
      expect(rows(pad)).toHaveLength(1);
      const archive = within(pad).getByRole('button', { name: 'Archive' });
      archive.focus();
      fireEvent.click(archive);
      expect(within(pad).getByText('No note matches')).toBeInTheDocument();
      fireEvent.change(within(pad).getByRole('searchbox'), { target: { value: '' } });
      fireEvent.click(within(pad).getByRole('radio', { name: 'Archived' }));
      const archivedAt = () => server.notes.find((note) => note.text === 'Old')?.archivedAt;
      await waitFor(() => expect(archivedAt()).toEqual(expect.any(Number)));
      fireEvent.click(within(pad).getByRole('button', { name: 'Restore' }));
      expect(within(pad).getByText('Nothing is archived')).toBeInTheDocument();
      await waitFor(() => expect(archivedAt()).toBeNull());
    });

    it('keeps keyboard focus in the list when a row leaves it', async () => {
      server.reset([makeNote({ text: 'Below', createdAt: 1 }), makeNote({ text: 'Above', createdAt: 2 })]);
      render(<Shell />);
      const pad = await openPad();
      await waitFor(() => expect(rows(pad)).toHaveLength(2));
      const archive = within(rows(pad)[0]).getByRole('button', { name: 'Archive' });
      archive.focus();
      fireEvent.click(archive);
      expect(rows(pad)).toHaveLength(1);
      expect(rows(pad)[0]).toContainElement(document.activeElement as HTMLElement);
    });

    it('resets delete confirmation after a 409 conflict on an archived note so deleting v2 succeeds', async () => {
      const note = makeNote({ text: 'First', archivedAt: 1 });
      server.reset([note]);
      render(<Shell />);
      const pad = await openPad();
      const action = (name: string) => within(pad).findByRole('button', { name });
      fireEvent.click(within(pad).getByRole('radio', { name: 'Archived' }));
      fireEvent.click(await action('Delete'));
      act(() => notesStore.handleServerEvent(server.change({ ...note, text: 'Newer', version: 2 })));
      expect(within(pad).getByText('Newer')).toBeInTheDocument();

      fireEvent.click(await action('Delete'));
      await waitFor(() => expect(within(pad).getByRole('alert')).toHaveTextContent('not deleted'));
      expect(within(pad).queryByRole('button', { name: 'Keep' })).toBeNull();
      expect(server.notes).toHaveLength(1);

      fireEvent.click(await action('Delete'));
      fireEvent.click(await action('Delete'));
      await waitFor(() => expect(server.notes).toEqual([]));
    });

    it('exits edit delete confirmation after a 409 conflict or live change so conflict controls appear', async () => {
      const note = makeNote({ text: 'First' });
      server.reset([note]);
      render(<Shell />);
      const pad = await openPad();
      const action = (name: string) => within(pad).findByRole('button', { name });
      fireEvent.click(await action('Edit'));
      fireEvent.click(await action('Delete'));
      // Server changes unseen before the operator confirms delete of v1.
      server.change({ ...note, text: 'Newer', version: 2 });
      fireEvent.click(await action('Delete'));

      await waitFor(() => expect(within(pad).getByText('Newer')).toBeInTheDocument());
      expect(within(pad).queryByRole('button', { name: 'Keep' })).toBeNull();
      expect(within(pad).getByRole('button', { name: 'Discard mine' })).toBeInTheDocument();
      expect(within(pad).getByRole('button', { name: 'Replace it with mine' })).toBeInTheDocument();
      expect(within(pad).getByRole('button', { name: 'Keep both' })).toBeInTheDocument();
      expect(server.notes).toHaveLength(1);
    });

    it('exits edit delete confirmation immediately when a live change makes the edit conflict', async () => {
      const note = makeNote({ text: 'First' });
      server.reset([note]);
      render(<Shell />);
      const pad = await openPad();
      const action = (name: string) => within(pad).findByRole('button', { name });
      fireEvent.click(await action('Edit'));
      fireEvent.click(await action('Delete'));
      expect(within(pad).getByRole('button', { name: 'Keep' })).toBeInTheDocument();

      act(() => notesStore.handleServerEvent(server.change({ ...note, text: 'Newer', version: 2 })));
      expect(within(pad).queryByRole('button', { name: 'Keep' })).toBeNull();
      expect(within(pad).getByRole('button', { name: 'Discard mine' })).toBeInTheDocument();
      expect(within(pad).getByRole('button', { name: 'Replace it with mine' })).toBeInTheDocument();
      expect(within(pad).getByRole('button', { name: 'Keep both' })).toBeInTheDocument();
    });

    it('asks before it deletes', async () => {
      server.reset([makeNote({ text: 'Archived', archivedAt: 5 })]);
      render(<Shell />);
      const pad = await openPad();
      fireEvent.click(within(pad).getByRole('radio', { name: 'Archived' }));
      fireEvent.click(await within(pad).findByRole('button', { name: 'Delete' }));
      expect(within(pad).getByRole('button', { name: 'Keep' })).toHaveFocus();
      fireEvent.click(within(pad).getByRole('button', { name: 'Keep' }));
      expect(server.sent('DELETE')).toEqual([]);
      fireEvent.click(within(pad).getByRole('button', { name: 'Delete' }));
      fireEvent.click(within(pad).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(server.notes).toEqual([]));
      await waitFor(() => expect(rows(pad)).toEqual([]));
    });

    it('edits in place, and shows both texts when another device got there first', async () => {
      const note = makeNote({ text: 'Draft' });
      server.reset([note]);
      render(<Shell />);
      const pad = await openPad();
      fireEvent.click(await within(pad).findByRole('button', { name: 'Edit' }));
      const editor = within(pad).getByRole('textbox', { name: 'Edit note' });
      expect(editor).toHaveFocus();
      fireEvent.change(editor, { target: { value: 'Mine' } });
      act(() => notesStore.handleServerEvent(server.change({ ...note, text: 'Theirs', version: 2 })));
      expect(within(pad).getByRole('alert')).toHaveTextContent('changed on another device');
      expect(within(pad).getByText('Theirs')).toBeInTheDocument();
      expect(editor).toHaveValue('Mine');
      fireEvent.keyDown(editor, { key: 'Enter' });
      expect(server.sent('PATCH')).toEqual([]);
      fireEvent.click(within(pad).getByRole('button', { name: 'Keep both' }));
      await waitFor(() => expect(server.notes.map((other) => other.text)).toEqual(['Theirs', 'Mine']));
    });

    it.each(['Keep both', 'Save as a new note'])('guards the limit and pending save for %s', async (action) => {
      const note = makeNote({ text: 'Draft' });
      server.reset([note]);
      render(<Shell />);
      const pad = await openPad();
      fireEvent.click(await within(pad).findByRole('button', { name: 'Edit' }));
      const editor = within(pad).getByRole('textbox', { name: 'Edit note' });
      fireEvent.change(editor, { target: { value: 'x'.repeat(20_001) } });
      act(() => notesStore.handleServerEvent(server.change(action === 'Keep both'
        ? { ...note, text: 'Theirs', version: 2 } : { deletedId: note.id })));
      const save = within(pad).getByRole('button', { name: action });
      expect(save).toBeDisabled();
      if (action === 'Keep both') expect(within(pad).getByText('Replace it with mine')).toBeDisabled();
      fireEvent.change(editor, { target: { value: 'Mine' } });
      fireEvent.click(save);
      expect(save).toBeDisabled();
      expect(editor).toHaveAttribute('readonly');
      await waitFor(() => expect(editor).not.toBeInTheDocument());
    });

    it('leaves Escape to the composer while the operator writes there', async () => {
      render(<Shell />);
      const pad = await openPad();
      composer().focus();
      fireEvent.keyDown(composer(), { key: 'Escape' });
      expect(pad).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(composer()).toHaveFocus();
    });

    it.each([
      ['a modal dialog', <div role="dialog" aria-modal="true" aria-label="Settings" />],
      ["the browser's own dialog", <dialog open />],
    ])('leaves Escape to %s above the dock even when focus is on document.body', async (_kind, dialog) => {
      render(
        <>
          <Shell />
          {dialog}
        </>,
      );
      const pad = await openPad();
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(pad).toBeInTheDocument();
    });

    it('does not auto-focus the dock search field on coarse-pointer landscape screens', async () => {
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }));
      render(<Shell />);
      const pad = await openPad();
      expect(within(pad).getByRole('searchbox')).not.toHaveFocus();
      expect(pad).toHaveFocus();
    });

    it('keeps archived search through a placement change in both directions', async () => {
      const media = Object.assign(new EventTarget(), { matches: false });
      vi.stubGlobal('matchMedia', (query: string) => query.includes('639px') ? media : null);
      render(<Shell />);
      const pad = await openPad();
      fireEvent.click(within(pad).getByRole('radio', { name: 'Archived' }));
      fireEvent.change(within(pad).getByRole('searchbox'), { target: { value: 'invoice' } });
      for (const phone of [true, false]) {
        media.matches = phone;
        act(() => { media.dispatchEvent(new Event('change')); });
        const view = await screen.findByRole(phone ? 'dialog' : 'complementary', { name: 'Notes' });
        expect(within(view).getByRole('searchbox', { name: 'Search archived notes' })).toHaveValue('invoice');
      }
    });

    it('returns focus to the opener after reopening Notes with an unchanged edit', async () => {
      server.reset([makeNote({ text: 'Draft' })]);
      render(<Shell />);
      const pad = await openPad();
      fireEvent.click(await within(pad).findByRole('button', { name: 'Edit' }));
      expect(within(pad).getByRole('textbox', { name: 'Edit note' })).toHaveFocus();
      fireEvent.click(within(pad).getByRole('button', { name: 'Close notes' }));
      expect(composer()).toHaveFocus();

      const reopened = await openPad();
      expect(within(reopened).getByRole('textbox', { name: 'Edit note' })).toHaveValue('Draft');
      expect(within(reopened).getByRole('searchbox')).toHaveFocus();
      fireEvent.click(within(reopened).getByRole('button', { name: 'Close notes' }));
      expect(composer()).toHaveFocus();
    });

    it('keeps the return target when Open notes runs again in the palette', async () => {
      const page = render(<Shell />);
      const pad = await openPad();
      page.rerender(<Shell palette />);
      const command = screen.getByRole('button', { name: 'Open notes' });
      command.focus();
      fireEvent.click(command);
      within(pad).getByRole('searchbox').focus();
      page.rerender(<Shell />);
      fireEvent.click(within(pad).getByRole('button', { name: 'Close notes' }));
      expect(composer()).toHaveFocus();
    });

    it('opens on a new note on a phone and takes the whole screen for the list', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('639px'), addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
      }));
      render(<Shell />);
      fireEvent.click(screen.getByRole('button', { name: 'New note' }));
      expect(field()).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'All notes' }));
      const pad = await screen.findByRole('dialog', { name: 'Notes' });
      expect(within(pad).getByRole('searchbox')).not.toHaveFocus();
      fireEvent.keyDown(pad, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });
});
