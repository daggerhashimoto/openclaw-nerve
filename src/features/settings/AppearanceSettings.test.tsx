import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceSettings } from './AppearanceSettings';

const mockTogglePerformanceMode = vi.fn();
const mockToggleSystemResources = vi.fn();
let showSystemResources = false;
const mockSetTheme = vi.fn();
const applyAppearance = vi.fn();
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
    modelsVisible: true,
    toggleModelsVisible: vi.fn(),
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
  });

  function openOptions(name: string): string[] {
    fireEvent.click(screen.getByRole('button', { name }));
    const listbox = screen.getByRole('listbox', { name });
    return within(listbox).getAllByRole('option').map((option) => option.textContent ?? '');
  }

  it('previews Night choices without committing them and offers recovery on failure', () => {
    theme = 'workbench-night';
    applyAppearance.mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<AppearanceSettings />);
    const sample = screen.getByRole('group', { name: 'Sample conversation' });
    openOptions('Select font size');
    fireEvent.pointerDown(screen.getByRole('option', { name: '24px' }));
    expect(sample).toHaveStyle({ fontSize: '24px' });
    expect(document.documentElement.style.getPropertyValue('--font-size-base')).not.toBe('24px');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sample).toHaveStyle({ fontSize: '15px' });
    expect(applyAppearance).not.toHaveBeenCalled();
    openOptions('Select theme');
    fireEvent.pointerDown(screen.getByRole('option', { name: 'Workbench Paper' }));
    expect(mockSetTheme).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t save');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(applyAppearance).toHaveBeenLastCalledWith({ theme: 'workbench-paper', font: 'atkinson-hyperlegible', fontSize: 15 });
    expect(screen.queryByRole('alert')).toBeNull();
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

    const toggle = screen.getByRole('switch', { name: 'Show system resources in the status bar' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    expect(mockToggleSystemResources).toHaveBeenCalledTimes(1);
  });

  it('reflects the readout being on', () => {
    showSystemResources = true;

    render(<AppearanceSettings />);

    expect(screen.getByRole('switch', { name: 'Show system resources in the status bar' })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers the four current themes and no style control', () => {
    render(<AppearanceSettings />);

    expect(screen.queryByRole('button', { name: 'Select style' })).toBeNull();
    expect(openOptions('Select theme')).toEqual(['Night', 'Daylight', 'Workbench Night', 'Workbench Paper']);
  });

  it.each([
    ['Select font size', 'Cancel'],
    ['Select font size', 'Apply'],
    ['Select font', 'Apply'],
    ['Select theme', 'Cancel'],
  ])('returns focus to %s after %s without replacing Appearance', (name, action) => {
    theme = 'workbench-night';
    if (action === 'Apply') applyAppearance.mockReturnValueOnce(true);
    render(<AppearanceSettings />);
    const selector = screen.getByRole('button', { name });
    selector.focus();
    for (const key of ['Enter', 'End', 'Enter']) fireEvent.keyDown(selector, { key });
    const button = screen.getByRole('button', { name: action });
    button.focus();
    fireEvent.click(button);
    expect(selector).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('keeps keyboard focus in Appearance across both selector replacements', () => {
    const view = render(<AppearanceSettings />);
    const trigger = screen.getByRole('button', { name: 'Select theme' });
    expect(trigger).not.toHaveFocus();
    trigger.focus();
    for (const key of ['Enter', 'ArrowDown', 'ArrowDown', 'Enter']) {
      fireEvent.keyDown(trigger, { key });
    }
    expect(mockSetTheme).toHaveBeenCalledWith('workbench-night');
    theme = 'workbench-night';
    view.rerender(<AppearanceSettings />);
    const preview = screen.getByRole('button', { name: 'Select theme' });
    expect(preview).toHaveFocus();
    for (const key of ['Enter', 'End', 'Enter']) fireEvent.keyDown(preview, { key });
    applyAppearance.mockReturnValueOnce(true);
    const apply = screen.getByRole('button', { name: 'Apply' });
    apply.focus();
    fireEvent.click(apply);
    theme = 'workbench-paper';
    view.rerender(<AppearanceSettings />);
    expect(screen.getByRole('button', { name: 'Select theme' })).toHaveFocus();
  });

  it('switches the theme through the Theme control', () => {
    render(<AppearanceSettings />);

    openOptions('Select theme');
    fireEvent.pointerDown(screen.getByRole('option', { name: 'Daylight' }));

    expect(mockSetTheme).toHaveBeenCalledExactlyOnceWith('nerve-light');
  });

  it('offers the Nerve default as the first UI font', () => {
    render(<AppearanceSettings />);

    expect(screen.getByRole('button', { name: 'Select font' })).toHaveTextContent('Nerve default');
  });
});
