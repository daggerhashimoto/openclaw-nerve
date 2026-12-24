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
  expect(box.style.getPropertyValue('--note-center')).not.toContain('safe-area-inset-bottom');
  expect(box.style.getPropertyValue('--note-room')).toBe('308px');
  expect(box.style.getPropertyValue('--note-bottom-inset')).toBe('0px');
  // The shared dialog's own top and height give way to these.
  expect(box.className).toContain('flex flex-col');
  expect(box.className).toContain('top-[var(--note-center');
  expect(box.className).not.toContain('top-[calc(50%');
  expect(box.className).toContain('max-h-[calc(var(--note-room');
  expect(box.className).toContain('var(--note-bottom-inset,env(safe-area-inset-bottom,0px))');
  const field = screen.getByRole('textbox', { name: 'Note' });
  expect(field.className).toContain('min-h-[clamp(0px,calc(var(--note-room,100dvh)-11rem),5.2rem)]');
  expect(field.className).not.toContain('min-h-[4.8rem]');
});

it('clears a reopened box when the previous in-flight save succeeds, without dropping new edits', async () => {
  let finishFirst!: (kept: boolean) => void;
  const capture = vi.spyOn(notesStore, 'capture').mockReturnValueOnce(new Promise((resolve) => {
    finishFirst = resolve;
  }));

  const first = render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'Slow note' } });
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Note' }), { key: 'Enter' });
  expect(capture).toHaveBeenCalledTimes(1);

  first.unmount();
  render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue('Slow note');

  await act(async () => finishFirst(true));
  expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(capture).toHaveBeenCalledTimes(1);
});

it('keeps text edited in a reopened box when the previous in-flight save succeeds', async () => {
  let finishFirst!: (kept: boolean) => void;
  vi.spyOn(notesStore, 'capture').mockReturnValueOnce(new Promise((resolve) => {
    finishFirst = resolve;
  }));

  const first = render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'First thought' } });
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Note' }), { key: 'Enter' });

  first.unmount();
  render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'Second thought' } });

  await act(async () => finishFirst(true));
  expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue('Second thought');
});

it('recomputes textarea height on window resize and orientation change', () => {
  render(<CaptureDialog agentName="Kim" onClose={vi.fn()} discardDictationRef={{ current: null }} />);
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  let scrollHeight = 48;
  Object.defineProperty(field, 'scrollHeight', { configurable: true, get: () => scrollHeight });

  fireEvent.change(field, { target: { value: 'A line that wraps when narrow' } });
  expect(field.style.height).toBe('48px');

  scrollHeight = 96;
  fireEvent(window, new Event('resize'));
  expect(field.style.height).toBe('96px');

  scrollHeight = 72;
  fireEvent(window, new Event('orientationchange'));
  expect(field.style.height).toBe('72px');
});
