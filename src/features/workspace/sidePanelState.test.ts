import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { lastWideTab, resetSidePanelState, showEverything, useSidePanelState, widestPanel } from './sidePanelState';

function panel() {
  return renderHook(() => useSidePanelState()).result;
}

describe('useSidePanelState', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetSidePanelState();
  });

  it('starts with Agents at 608 beside the chat', () => {
    expect(panel().current).toMatchObject({ tab: 'agents', only: null, whole: false, width: 608 });
  });

  it('is one state for everyone who asks', () => {
    const one = panel();
    const other = panel();
    act(() => one.current.openTab('crons'));
    expect(other.current.tab).toBe('crons');
  });

  it('remembers the tab and the width', () => {
    const state = panel();
    act(() => {
      state.current.openTab('config');
      state.current.setWidth(700.4);
    });
    act(resetSidePanelState);
    expect(state.current).toMatchObject({ tab: 'config', width: 700 });
  });

  it.each([['kanban', 'tasks'], ['memory', 'memory'], ['files', 'agents']])('reads the stored tab %s as %s', (stored, tab) => {
    localStorage.setItem('nerve-workspace-tab', stored);
    resetSidePanelState();
    expect(panel().current.tab).toBe(tab);
  });

  it.each(['', 'wide', '12', 'Infinity'])('falls back to 608 for the stored width "%s"', (stored) => {
    localStorage.setItem('nerve-panel-width', stored);
    resetSidePanelState();
    expect(panel().current.width).toBe(608);
  });

  it('knows the last tab after Agents, also in a page that was loaded again', () => {
    expect(lastWideTab()).toBe('memory');
    const state = panel();
    act(() => state.current.openTab('crons'));
    act(resetSidePanelState);
    expect(lastWideTab()).toBe('crons');
    act(() => state.current.openTab('agents'));
    act(resetSidePanelState);
    expect(lastWideTab()).toBe('crons');
  });

  it('never gets narrower than 440', () => {
    const state = panel();
    act(() => state.current.setWidth(100));
    expect(state.current.width).toBe(440);
    act(() => state.current.setWidth(Number.NaN));
    expect(state.current.width).toBe(440);
  });

  it('opens Agents with only what a count asks for, and shows everything on the second press', () => {
    const state = panel();
    act(() => state.current.openTab('crons'));
    act(() => state.current.showOnly('failed'));
    expect(state.current).toMatchObject({ tab: 'agents', only: 'failed' });
    act(() => state.current.showOnly('working'));
    expect(state.current.only).toBe('working');
    act(() => state.current.showOnly('working'));
    expect(state.current.only).toBeNull();
  });

  it('brings the filtered list back when another tab stands in front of it', () => {
    const state = panel();
    act(() => state.current.showOnly('failed'));
    act(() => state.current.openTab('memory'));
    act(() => state.current.showOnly('failed'));
    expect(state.current).toMatchObject({ tab: 'agents', only: 'failed' });
    act(showEverything);
    expect(state.current.only).toBeNull();
  });

  it('gives the window to the four wide tabs only', () => {
    const state = panel();
    act(() => state.current.setWhole(true));
    expect(state.current.whole).toBe(false);
    act(() => state.current.openTab('crons'));
    act(() => state.current.setWhole(true));
    act(() => state.current.openTab('tasks'));
    expect(state.current.whole).toBe(true);
    act(resetSidePanelState);
    expect(state.current).toMatchObject({ tab: 'tasks', whole: true });
    act(() => state.current.openTab('agents'));
    expect(state.current.whole).toBe(false);
  });

  it('leaves the chat 520 of the window, and the panel at least 440', () => {
    expect(widestPanel(1440)).toBe(920);
    expect(widestPanel(900)).toBe(440);
  });
});
