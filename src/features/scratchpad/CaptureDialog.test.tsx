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
