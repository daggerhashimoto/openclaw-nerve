import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceSettings } from './AppearanceSettings';

const mockTogglePerformanceMode = vi.fn();
const mockToggleSystemResources = vi.fn();
let showSystemResources = false;
const mockSetTheme = vi.fn();
const applyAppearance = vi.fn();
const tell = vi.fn();
let performanceMode = false;
let theme = 'nerve-dark';

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({
    showHiddenWorkspaceEntries: false,
    toggleShowHiddenWorkspaceEntries: vi.fn(),
    commandPaletteButtonVisible: true,
    toggleCommandPaletteButtonVisible: vi.fn(),
    kanbanVisible: true,
    toggleKanbanVisible: vi.fn(),
    performanceMode,
    togglePerformanceMode: mockTogglePerformanceMode,
    showSystemResources,
    toggleShowSystemResources: mockToggleSystemResources,
    theme,
    setTheme: mockSetTheme,
    applyAppearance,
    font: 'atkinson-hyperlegible',
    setFont: vi.fn(),
    fontSize: 15,
    setFontSize: vi.fn(),
    editorFontSize: 13,
    setEditorFontSize: vi.fn(),
  }),
}));

describe('AppearanceSettings', () => {
  // jsdom has no scrollIntoView; InlineSelect calls it to keep the highlighted option visible.
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'scrollIntoView');
  beforeAll(() => {
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  });
  afterAll(() => {
    if (originalScrollIntoView) {
      Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
    } else {
      delete (window.HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  beforeEach(() => {
    performanceMode = false;
    showSystemResources = false;
    mockToggleSystemResources.mockClear();
    theme = 'nerve-dark';
    mockTogglePerformanceMode.mockClear();
    mockSetTheme.mockClear();
    applyAppearance.mockReset().mockReturnValue(true);
    tell.mockClear();
  });

  function openOptions(name: string): string[] {
    fireEvent.click(screen.getByRole('button', { name }));
    const listbox = screen.getByRole('listbox', { name });
    return within(listbox).getAllByRole('option').map((option) => option.textContent ?? '');
  }

  it('applies a theme at once and offers the way back', () => {
    render(<AppearanceSettings tell={tell} />);

    expect(screen.getByRole('radio', { name: 'Night' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Workbench Paper' }));

    expect(applyAppearance).toHaveBeenLastCalledWith({ theme: 'workbench-paper', font: 'atkinson-hyperlegible', fontSize: 15 });
    expect(tell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'The theme is Workbench Paper.' }));
    tell.mock.calls[0][0].undo();
    expect(applyAppearance).toHaveBeenLastCalledWith({ theme: 'nerve-dark', font: 'atkinson-hyperlegible', fontSize: 15 });
  });

  it.each([
    ['Nord', 'palette-nord'],
    ['Dracula', 'palette-dracula'],
    ['Catppuccin Mocha', 'palette-catppuccin-mocha'],
    ['Tokyo Night', 'palette-tokyo-night'],
    ['GitHub Light', 'palette-github-light'],
    ['Solarized Light', 'palette-solarized-light'],
    ['Ayu Dark', 'palette-ayu-dark'],
    ['Ayu Mirage', 'palette-ayu-mirage'],
    ['Ayu Light', 'palette-ayu-light'],
    ['Aura', 'palette-aura'],
    ['Gruvbox Dark', 'palette-gruvbox-dark'],
    ['Gruvbox Light', 'palette-gruvbox-light'],
    ['Rosé Pine', 'palette-rose-pine'],
    ['One Dark', 'palette-one-dark'],
  ])('picks %s without changing the font or size', (label, id) => {
    render(<AppearanceSettings tell={tell} />);
    fireEvent.click(screen.getByRole('radio', { name: label }));
    expect(applyAppearance).toHaveBeenCalledExactlyOnceWith({ theme: id, font: 'atkinson-hyperlegible', fontSize: 15 });
  });

  it('says so when the browser does not keep a pick, and applies it for now', () => {
    applyAppearance.mockReturnValueOnce(false);
    render(<AppearanceSettings tell={tell} />);

    fireEvent.click(screen.getByRole('radio', { name: 'Daylight' }));
    expect(mockSetTheme).toHaveBeenCalledExactlyOnceWith('nerve-light');
    expect(screen.getByRole('alert')).toHaveTextContent('This browser did not keep your choice');

    fireEvent.click(screen.getByRole('radio', { name: 'Workbench Night' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('moves and picks with the arrows, as one stop of Tab', () => {
    render(<AppearanceSettings tell={tell} />);
    const night = screen.getByRole('radio', { name: 'Night' });

    expect(screen.getAllByRole('radio').filter((theme) => theme.tabIndex === 0)).toEqual([night]);
    night.focus();
    fireEvent.keyDown(night, { key: 'ArrowRight' });
    expect(applyAppearance).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'nerve-light' }));
    expect(screen.getByRole('radio', { name: 'Daylight' })).toHaveFocus();
  });

  it('moves into the new palettes with the keyboard', () => {
    theme = 'workbench-paper';
    render(<AppearanceSettings tell={tell} />);
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Workbench Paper' }), { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'Nord' })).toHaveFocus();
    expect(applyAppearance).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'palette-nord' }));
  });

  it('applies a new font without changing the selected palette', () => {
    theme = 'palette-dracula';
    render(<AppearanceSettings tell={tell} />);
    openOptions('Font');
    fireEvent.pointerDown(screen.getByRole('option', { name: 'Lora' }));
    expect(applyAppearance).toHaveBeenLastCalledWith({ theme, font: 'lora', fontSize: 15 });
  });

  it('offers text sizes from 10 to 24, each with its way back', () => {
    render(<AppearanceSettings tell={tell} />);

    const sizes = openOptions('Text size');
    expect(sizes[0]).toBe('10');
    expect(sizes).toContain('13, the default');
    expect(sizes.at(-1)).toBe('24');
    fireEvent.pointerDown(screen.getByRole('option', { name: '24' }));
    expect(applyAppearance).toHaveBeenLastCalledWith(expect.objectContaining({ fontSize: 24 }));
    expect(tell).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'The text size is 24.' }));
  });

  it('renders the performance mode toggle', () => {
    render(<AppearanceSettings />);

    const toggle = screen.getByRole('switch', { name: /performance mode/i });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    expect(mockTogglePerformanceMode).toHaveBeenCalledTimes(1);
  });

  it('reflects enabled performance mode', () => {
    performanceMode = true;

    render(<AppearanceSettings />);

    expect(screen.getByRole('switch', { name: /performance mode/i })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers the status bar system resources readout, off until switched on', () => {
    render(<AppearanceSettings />);

    const toggle = screen.getByRole('switch', { name: 'Host in the status bar' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    expect(mockToggleSystemResources).toHaveBeenCalledTimes(1);
  });

  it('reflects the readout being on', () => {
    showSystemResources = true;

    render(<AppearanceSettings />);

    expect(screen.getByRole('switch', { name: 'Host in the status bar' })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers the system face as the first font', () => {
    render(<AppearanceSettings />);

    expect(screen.getByRole('button', { name: 'Font' })).toHaveTextContent('System default');
    expect(openOptions('Font')[0]).toBe('System default');
  });
});
