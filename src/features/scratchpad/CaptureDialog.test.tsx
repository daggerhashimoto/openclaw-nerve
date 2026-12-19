import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CaptureDialog } from './CaptureDialog';
import { notesStore } from './notesStore';

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ sttProvider: 'local', sttInputMode: 'hybrid' }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('blocks the mic and double Shift while saving and restores both after a failure', async () => {
  vi.stubGlobal('fetch', async () => Response.json({}));
  vi.stubGlobal('MediaRecorder', class {});
  const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  let finish!: (kept: boolean) => void;
  vi.spyOn(notesStore, 'capture').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  const field = screen.getByRole('textbox', { name: 'Note' });
  const mic = screen.getByRole('button', { name: 'Dictate' });
  const doubleShift = () => {
    for (let i = 0; i < 2; i++) {
      fireEvent.keyDown(field, { key: 'Shift', location: 1 });
      fireEvent.keyUp(field, { key: 'Shift', location: 1 });
    }
  };
  fireEvent.change(field, { target: { value: 'Saving' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect.soft(mic).toBeDisabled();
  doubleShift();
  fireEvent.click(mic);
  expect(getUserMedia).not.toHaveBeenCalled();

  await act(async () => finish(false));
  expect(mic).toBeEnabled();
  await act(async () => doubleShift());
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it('places the box over the keyboard on a touch screen and keeps the text below the visible height', () => {
  vi.stubGlobal('innerHeight', 568);
  vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height: 308, offsetTop: 0, scale: 1 }));
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  const box = screen.getByRole('dialog', { name: 'New note' });
  expect(box.style.getPropertyValue('--note-center')).toContain('154px');
  expect(box.style.getPropertyValue('--note-room')).toBe('308px');
  // The shared dialog's own top and height give way to these.
  expect(box.className).toContain('top-[var(--note-center');
  expect(box.className).not.toContain('top-[calc(50%');
  expect(box.className).toContain('max-h-[calc(var(--note-room');
  expect(screen.getByRole('textbox', { name: 'Note' }).className).toContain('calc(var(--note-room,100dvh)-11rem)');
});
