import '@testing-library/jest-dom';
import { File } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsProvider } from '@/contexts/SettingsContext';
import type { ToastMessage } from '@/hooks/useToast';
import { LIBRARY_KEY } from '@/lib/themeLibrary';
import { DEFAULT_THEME, loadStoredTheme, THEME_STORAGE_KEY } from '@/lib/themes';
import { AppearanceSettings } from './AppearanceSettings';

vi.mock('@/features/tts/useTTS', () => ({
  migrateTTSProvider: (provider: string) => provider,
  useTTS: () => ({ speak: vi.fn() }),
}));

function open() {
  const tell = vi.fn<(message: ToastMessage) => void>();
  const view = render(<SettingsProvider><AppearanceSettings tell={tell} /></SettingsProvider>);
  return { ...view, tell };
}

function upload(data: unknown) {
  const input = screen.getByLabelText('Import theme JSON');
  const file = new File([JSON.stringify(data)], 'local.json', { type: 'application/json' });
  fireEvent.change(input, { target: { files: [file] } });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.world;
  document.getElementById('hljs-theme')?.remove();
  document.querySelector('meta[name="theme-color"]')?.remove();
});

describe('Appearance theme library', () => {
  it('moves only through matches when the current theme is hidden, then clears a failed search', () => {
    open();
    const search = screen.getByRole('searchbox', { name: 'Search themes' });
    fireEvent.change(search, { target: { value: '  gRuVbOx ' } });
    const [first, last] = screen.getAllByRole('radio');
    expect(first).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(last).toHaveFocus();
    expect(last).toBeChecked();
    fireEvent.keyDown(last, { key: 'ArrowDown' });
    expect(first).toHaveFocus();
    expect(first).toBeChecked();
    fireEvent.change(search, { target: { value: 'no such palette' } });
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('No themes found');
    fireEvent.click(screen.getByRole('button', { name: 'Clear theme search' }));
    expect(search).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'Night' })).toBeInTheDocument();
  });

  it('downloads the bundled editor file and adds a matching palette only on request', async () => {
    const galleryRequest = vi.fn().mockResolvedValue(new Response(readFileSync(resolve('public/themes/night-owl.json'), 'utf8')));
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url === '/api/transcribe/config') return Response.json({});
      if (url === '/themes/night-owl.json') return galleryRequest(url, options);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'night-owl' } });
    const link = screen.getByRole('link', { name: 'Download Night Owl' });
    expect(link).toHaveAttribute('href', '/themes/night-owl.json');
    expect(link).toHaveAttribute('download', 'night-owl.json');
    expect(galleryRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Add Night Owl' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Night Owl' }));
    expect(galleryRequest).toHaveBeenCalledExactlyOnceWith('/themes/night-owl.json', { mode: 'same-origin', redirect: 'error' });
    expect(loadStoredTheme()).toBe('custom-gallery-night-owl');
    expect(document.documentElement.style.getPropertyValue('--color-background')).toBe('#011627');
  });

  it('keeps just safe color anchors, reloads, falls back on removal and restores before selecting on undo', async () => {
    const view = open();
    upload({ name: 'Frost', type: 'light', include: 'https://example.invalid/file', colors: {
      'editor.background': '#fff', 'editor.foreground': '#ffff', 'button.background': '#028',
      '--color-background': 'url(https://example.invalid/image)',
    } });
    fireEvent.click(await screen.findByRole('radio', { name: 'Frost' }));
    const saved = loadStoredTheme();
    expect(saved).toMatch(/^custom-/);
    expect(localStorage.getItem(LIBRARY_KEY)).not.toContain('example.invalid');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.getElementById('hljs-theme')).toHaveAttribute('href', '/hljs/workbench-paper.min.css');
    view.unmount();
    const { tell } = open();
    expect(screen.getByRole('radio', { name: 'Frost' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Frost' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe(DEFAULT_THEME);
    expect(screen.getByRole('radio', { name: 'Workbench Night' })).toBeChecked();
    act(() => tell.mock.calls.at(-1)?.[0].undo?.());
    expect(loadStoredTheme()).toBe(saved);
    expect(screen.getByRole('radio', { name: 'Frost' })).toBeChecked();
  });

  it('does not revive a removed theme from an earlier selection undo', async () => {
    const { tell } = open();
    upload({ name: 'Ember', colors: { 'editor.background': '#111', 'editor.foreground': '#eee' } });
    fireEvent.click(await screen.findByRole('radio', { name: 'Ember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Daylight' }));
    const previousUndo = tell.mock.calls.at(-1)?.[0].undo;
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ember' }));
    act(() => previousUndo?.());
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('nerve-light');
    expect(screen.getByRole('radio', { name: 'Daylight' })).toBeChecked();
    act(() => tell.mock.calls.at(-1)?.[0].undo?.());
    expect(screen.getByRole('radio', { name: 'Ember' })).not.toBeChecked();
    expect(loadStoredTheme()).toBe('nerve-light');
  });

  it('adds light and dark variants from a single tweakcn file', async () => {
    open();
    upload({ title: 'Coast', cssVars: {
      light: { background: '#fff', foreground: '#000' }, dark: { background: '#000', foreground: '#fff' },
    } });
    expect(await screen.findByRole('radio', { name: 'Coast Light' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Coast Dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--color-background')).toBe('#000000');
  });

  it('does not install untrusted styles or disturb the active theme when storage rejects an import', async () => {
    open();
    const data = { name: 'Untrusted', colors: { 'editor.background': 'var(--other)', 'editor.foreground': '#eee' } };
    upload(data);
    expect(await screen.findByRole('alert')).toHaveTextContent('opaque hex');
    expect(localStorage.getItem(LIBRARY_KEY)).toBeNull();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    data.colors['editor.background'] = '#111';
    upload(data);
    expect(await screen.findByRole('alert')).toHaveTextContent('free up space');
    expect(screen.queryByRole('radio', { name: 'Untrusted' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Workbench Night' })).toBeChecked();
  });
});
