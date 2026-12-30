import { describe, it, expect, vi } from 'vitest';
import type { Session } from '@/types';
import { themeNames, themes } from '@/lib/themes';
import { createCommands, createModelCommands, createSessionCommands, filterCommands } from './commands';

function makeSession(key: string, extra: Partial<Session> = {}): Session {
  return { sessionKey: key, ...extra };
}

function noopActions() {
  return {
    onNewSession: vi.fn(),
    onResetSession: vi.fn(),
    onToggleSound: vi.fn(),
    onSettings: vi.fn(),
    onSearch: vi.fn(),
    onAbort: vi.fn(),
    onSetTheme: vi.fn(),
    onSetFont: vi.fn(),
    onTtsProviderChange: vi.fn(),
    onToggleWakeWord: vi.fn(),
    onOpenSettings: vi.fn(),
    onRefreshSessions: vi.fn(),
    onRefreshMemory: vi.fn(),
  };
}

describe('createSessionCommands', () => {
  it('returns one command per input session with category "sessions"', () => {
    const sessions = [
      makeSession('agent:main:main', { label: 'Main' }),
      makeSession('agent:reviewer:main', { label: 'Reviewer' }),
    ];
    const cmds = createSessionCommands(sessions, '', 'Agent', vi.fn());
    expect(cmds).toHaveLength(2);
    expect(cmds.every((c) => c.category === 'sessions')).toBe(true);
  });

  it('marks exactly the current session as isActive', () => {
    const sessions = [
      makeSession('agent:main:main', { label: 'Main' }),
      makeSession('agent:reviewer:main', { label: 'Reviewer' }),
      makeSession('agent:planner:main', { label: 'Planner' }),
    ];
    const cmds = createSessionCommands(sessions, 'agent:reviewer:main', 'Agent', vi.fn());
    const active = cmds.filter((c) => c.isActive);
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe('session-agent:reviewer:main');
    expect(cmds.find((c) => c.id === 'session-agent:main:main')?.isActive).toBe(false);
  });

  it('makes nested subagent sessions matchable by displayName', () => {
    const sessions = [
      makeSession('agent:main:subagent:abc123', { displayName: 'reviewer' }),
    ];
    const cmds = createSessionCommands(sessions, '', 'Agent', vi.fn());
    expect(cmds[0].keywords).toContain('reviewer');
  });

  it('includes display label, label, displayName, identityName, root agent id, and session key in keywords', () => {
    const sessions = [
      makeSession('agent:planner:main', {
        label: 'Plan Bot',
        displayName: 'plan-display',
        identityName: 'Plan Identity',
      }),
    ];
    const cmds = createSessionCommands(sessions, '', 'Agent', vi.fn());
    const keywords = cmds[0].keywords ?? [];
    expect(keywords).toContain('Plan Bot');
    expect(keywords).toContain('plan-display');
    expect(keywords).toContain('Plan Identity');
    expect(keywords).toContain('planner');
    expect(keywords).toContain('agent:planner:main');
  });

  it('skips missing/empty fields without producing undefined entries', () => {
    const sessions = [makeSession('agent:bare:main')];
    const cmds = createSessionCommands(sessions, '', 'Agent', vi.fn());
    const keywords = cmds[0].keywords ?? [];
    expect(keywords.every((k) => typeof k === 'string' && k.length > 0)).toBe(true);
  });

  it('falls back to a usable display label via getSessionDisplayLabel when label is empty', () => {
    const sessions = [
      makeSession('agent:main:main'),
      makeSession('agent:planner:main', { identityName: 'Planner Ident' }),
    ];
    const cmds = createSessionCommands(sessions, '', 'Agent', vi.fn());
    expect(cmds[0].label).toBe('Agent (main)');
    expect(cmds[1].label).toBe('Planner Ident (planner)');
  });

  it('action calls onSelectSession with the right session key exactly once', () => {
    const onSelect = vi.fn();
    const sessions = [makeSession('agent:reviewer:main', { label: 'Reviewer' })];
    const cmds = createSessionCommands(sessions, '', 'Agent', onSelect);
    cmds[0].action();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('agent:reviewer:main');
  });

  it('returns an empty array for an empty session list', () => {
    expect(createSessionCommands([], '', 'Agent', vi.fn())).toEqual([]);
  });
});

describe('filterCommands with merged static + session commands', () => {
  const sessions = [
    makeSession('agent:main:main', { label: 'Main' }),
    makeSession('agent:main:subagent:abc', { displayName: 'reviewer' }),
    makeSession('agent:planner:main'),
  ];

  function buildAll(currentKey = '') {
    const statics = createCommands(noopActions());
    const sessionCmds = createSessionCommands(sessions, currentKey, 'Agent', vi.fn());
    return [...statics, ...sessionCmds];
  }

  it('sorts the sessions group before appearance and voice', () => {
    const all = buildAll();
    const sorted = filterCommands(all, '');
    const firstSessions = sorted.findIndex((c) => c.category === 'sessions');
    const firstAppearance = sorted.findIndex((c) => c.category === 'appearance');
    const firstVoice = sorted.findIndex((c) => c.category === 'voice');
    expect(firstSessions).toBeGreaterThanOrEqual(0);
    expect(firstSessions).toBeLessThan(firstAppearance);
    expect(firstSessions).toBeLessThan(firstVoice);
  });

  it('returns the subagent labelled "reviewer" for query "review" (case-insensitive)', () => {
    const all = buildAll();
    const lower = filterCommands(all, 'review');
    const upper = filterCommands(all, 'REVIEW');
    const expectedId = 'session-agent:main:subagent:abc';
    expect(lower.some((c) => c.id === expectedId)).toBe(true);
    expect(upper.some((c) => c.id === expectedId)).toBe(true);
  });

  it('matches a session by its root-agent id when label/displayName are empty', () => {
    const all = buildAll();
    const results = filterCommands(all, 'planner');
    expect(results.some((c) => c.id === 'session-agent:planner:main')).toBe(true);
  });
});

describe('createCommands appearance', () => {
  it('offers every current theme and no retired ones', () => {
    const actions = noopActions();
    const commands = createCommands(actions).filter((c) => c.id.startsWith('theme-'));
    expect(commands.map((c) => c.label)).toEqual(themeNames.map((name) => `Theme: ${themes[name].label}`));
    commands.find((c) => c.label === 'Theme: Tokyo Night')?.action();
    expect(actions.onSetTheme).toHaveBeenCalledExactlyOnceWith('palette-tokyo-night');
  });

  it('selects a local palette by its searchable label only while installed', () => {
    const actions = noopActions();
    const installed = [{ name: 'custom-42', label: 'Winter dusk' }] as const;
    filterCommands(createCommands(actions, installed), 'winter dusk').find((c) => c.label === 'Theme: Winter dusk')?.action();
    expect(actions.onSetTheme).toHaveBeenCalledExactlyOnceWith('custom-42');
    expect(createCommands(actions).find((c) => c.id === 'theme-custom-42')).toBeUndefined();
  });

  it('selects Fira Code by name', () => {
    const actions = noopActions();
    filterCommands(createCommands(actions), 'fira code').find((c) => c.label === 'Font: Fira Code')?.action();
    expect(actions.onSetFont).toHaveBeenCalledExactlyOnceWith('fira-code');
  });

  it('offers no style commands', () => {
    const ids = createCommands(noopActions()).map((c) => c.id);

    expect(ids.some((id) => id.startsWith('style-'))).toBe(false);
  });

  it('names the default font after the system face', () => {
    const labels = createCommands(noopActions()).map((c) => c.label);

    expect(labels).toContain('Font: System default');
  });
});

describe('createCommands sound command', () => {
  it('is named for sounds and spoken replies and still found by sound searches', () => {
    const onToggleSound = vi.fn();
    const cmds = createCommands({ ...noopActions(), onToggleSound });
    const sound = cmds.find((c) => c.id === 'sound');

    expect(sound?.label).toBe('Sounds and spoken replies, on or off');
    for (const query of ['sound', 'sound effects', 'spoken', 'tts', 'mute']) {
      expect(filterCommands(cmds, query).some((c) => c.id === 'sound')).toBe(true);
    }
    sound!.action();
    expect(onToggleSound).toHaveBeenCalledTimes(1);
  });
});

describe('createCommands usage', () => {
  // The Usage panel is a top bar button; a palette toggle for it changed a setting nothing read.
  it('offers no Usage panel toggle', () => {
    const cmds = createCommands(noopActions());

    expect(cmds.some((c) => c.id === 'toggle-telemetry')).toBe(false);
    expect(cmds.some((c) => /usage/i.test(c.label))).toBe(false);
  });
});

describe('createCommands view commands', () => {
  it('palette offers Go to Desk, which also comes up for the old name', () => {
    for (const canShowKanban of [true, false]) {
      const onSetViewMode = vi.fn();
      const cmds = createCommands({ ...noopActions(), onSetViewMode, canShowKanban });
      const desk = cmds.find((c) => c.label === 'Go to Desk');
      expect(desk).toBeDefined();
      expect(desk!.keywords).toEqual(expect.arrayContaining(['desk', 'attention']));
      for (const query of ['attention', 'Go to Attention', 'desk']) {
        expect(filterCommands(cmds, query).map((c) => c.id)).toContain('open-attention');
      }
      desk!.action();
      expect(onSetViewMode).toHaveBeenCalledWith('attention');
      expect(cmds.some((c) => c.label === 'Go to Chat')).toBe(true);
      expect(cmds.some((c) => c.label === 'Go to Tasks')).toBe(canShowKanban);
    }
  });

  it('New task runs onCreateTask, which opens Tasks with the create dialog', () => {
    const onSetViewMode = vi.fn();
    const onCreateTask = vi.fn();
    const cmds = createCommands({ ...noopActions(), onSetViewMode, onCreateTask, canShowKanban: true });
    const createTask = cmds.find((c) => c.id === 'create-kanban-task');
    expect(createTask?.label).toBe('New task');
    expect(createTask?.category).toBe('kanban');
    createTask!.action();
    expect(onCreateTask).toHaveBeenCalledTimes(1);
    // The app's onCreateTask switches the view itself.
    expect(onSetViewMode).not.toHaveBeenCalled();
  });

  it('offers no Create task without onCreateTask or when Tasks is hidden', () => {
    const withoutHandler = createCommands({ ...noopActions(), onSetViewMode: vi.fn(), canShowKanban: true });
    expect(withoutHandler.some((c) => c.id === 'create-kanban-task')).toBe(false);
    expect(withoutHandler.some((c) => c.id === 'open-kanban')).toBe(true);

    const hidden = createCommands({ ...noopActions(), onSetViewMode: vi.fn(), onCreateTask: vi.fn(), canShowKanban: false });
    expect(hidden.some((c) => c.id === 'create-kanban-task')).toBe(false);
  });

  it('palette offers Go to Today when the app can open it', () => {
    const onOpenToday = vi.fn();
    const without = createCommands({ ...noopActions(), onSetViewMode: vi.fn() });
    expect(without.some((c) => c.label === 'Go to Today')).toBe(false);
    const cmds = createCommands({ ...noopActions(), onSetViewMode: vi.fn(), onOpenToday });
    const today = cmds.find((c) => c.label === 'Go to Today');
    expect(today?.category).toBe('navigation');
    today!.action();
    expect(onOpenToday).toHaveBeenCalledTimes(1);
  });
});

describe('models commands', () => {
  it('opens Models in Settings only where it is offered', () => {
    const onOpenModels = vi.fn();
    const find = (open?: () => void) => createCommands({ ...noopActions(), onOpenModels: open }).find((c) => c.id === 'open-models');
    expect(find()).toBeUndefined();
    find(onOpenModels)?.action();
    expect(onOpenModels).toHaveBeenCalledOnce();
  });

  it('sets one agent\'s model by its name', () => {
    const onOpenModels = vi.fn();
    const [kim] = createModelCommands([{ id: 'main', name: 'Kim' }], onOpenModels);
    expect(kim.label).toBe('Set model and effort: Kim');
    kim.action();
    expect(onOpenModels).toHaveBeenCalledWith('main');
  });
});
