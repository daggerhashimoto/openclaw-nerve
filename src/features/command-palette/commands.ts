import type { Command } from './types';
import { themes, themeNames, type ThemeName } from '@/lib/themes';
import { fonts, type FontName } from '@/lib/fonts';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { Session } from '@/types';
import { getSessionKey } from '@/types';
import { getRootAgentId, getSessionDisplayLabel } from '@/features/sessions/sessionKeys';

export type ViewMode = 'attention' | 'chat' | 'kanban' | 'models';

export interface CommandActions {
  onNewSession: () => void;
  onResetSession: () => void;
  onToggleSound: () => void;
  onSettings: () => void;
  onSearch: () => void;
  onAbort?: () => void;
  onSetTheme: (theme: ThemeName) => void;
  onSetFont: (font: FontName) => void;
  onTtsProviderChange: (provider: TTSProvider) => void;
  onToggleWakeWord: () => void;
  onOpenSettings: () => void;
  onRefreshSessions: () => void;
  onRefreshMemory: () => void;
  onSetViewMode?: (mode: ViewMode) => void;
  /** Opens the Attention view on its Today digest. */
  onOpenToday?: () => void;
  /** Whether the Models view is there to go to. */
  canShowModels?: boolean;
  /** Opens Tasks with its create task dialog open. Without it the palette offers no Create task. */
  onCreateTask?: () => void;
  canShowKanban?: boolean;
}

const FONT_LABELS: Record<FontName, string> = {
  'atkinson-hyperlegible': 'Nerve default',
  'instrument-sans': 'Instrument Sans',
  'space-grotesk': 'Space Grotesk',
  'jetbrains-mono': 'JetBrains Mono',
  'atkinson-next': 'Atkinson Hyperlegible',
};

/** Build the full list of command-palette commands from action callbacks. */
export function createCommands(actions: CommandActions): Command[] {
  const themeCommands: Command[] = themeNames.map((key) => ({
    id: `theme-${key}`,
    label: `Theme: ${themes[key].label}`,
    action: () => actions.onSetTheme(key),
    category: 'appearance' as const,
    keywords: ['theme', 'color', 'dark', 'light', key.replace(/-/g, ' '), themes[key].label],
  }));

  const fontCommands: Command[] = (Object.keys(fonts) as FontName[]).map((key) => ({
    id: `font-${key}`,
    label: `Font: ${FONT_LABELS[key] || key}`,
    action: () => actions.onSetFont(key),
    category: 'appearance' as const,
    keywords: ['font', 'typeface', 'typography', key.replace(/-/g, ' ')],
  }));

  return [
    {
      id: 'search',
      label: 'Search messages',
      shortcut: '⌘F',
      action: actions.onSearch,
      category: 'navigation',
      keywords: ['find', 'filter'],
    },
    ...(actions.onAbort ? [{
      id: 'abort',
      label: 'Stop generation',
      shortcut: 'Esc',
      action: actions.onAbort,
      category: 'actions' as const,
      keywords: ['cancel', 'stop', 'abort'],
    }] : []),
    {
      id: 'new-session',
      label: 'Create session',
      action: actions.onNewSession,
      category: 'actions',
      keywords: ['new', 'session', 'agent', 'subagent', 'spawn', 'create', 'launch'],
    },
    {
      id: 'reset',
      label: 'Reset session',
      action: actions.onResetSession,
      category: 'actions',
      keywords: ['clear', 'new', 'fresh'],
    },
    {
      id: 'refresh-sessions',
      label: 'Refresh sessions',
      action: actions.onRefreshSessions,
      category: 'actions',
      keywords: ['refresh', 'reload', 'sessions'],
    },
    {
      id: 'refresh-memory',
      label: 'Refresh memory',
      action: actions.onRefreshMemory,
      category: 'actions',
      keywords: ['refresh', 'reload', 'memory'],
    },
    {
      id: 'open-settings',
      label: 'Open settings',
      action: actions.onOpenSettings,
      category: 'navigation',
      keywords: ['settings', 'config', 'preferences'],
    },
    {
      id: 'sound',
      label: 'Toggle sounds and spoken replies',
      action: actions.onToggleSound,
      category: 'settings',
      keywords: ['audio', 'mute', 'sfx', 'sound effects', 'tts'],
    },
    {
      id: 'settings',
      label: 'Connection settings',
      action: actions.onSettings,
      category: 'settings',
      keywords: ['config', 'connect', 'gateway'],
    },
    // TTS commands
    {
      id: 'tts-openai',
      label: 'TTS: Switch to OpenAI',
      action: () => actions.onTtsProviderChange('openai' as TTSProvider),
      category: 'voice',
      keywords: ['tts', 'voice', 'speech', 'openai'],
    },
    {
      id: 'tts-replicate',
      label: 'TTS: Switch to Replicate',
      action: () => actions.onTtsProviderChange('replicate' as TTSProvider),
      category: 'voice',
      keywords: ['tts', 'voice', 'speech', 'replicate', 'qwen'],
    },
    {
      id: 'tts-edge',
      label: 'TTS: Switch to Edge (free)',
      action: () => actions.onTtsProviderChange('edge' as TTSProvider),
      category: 'voice',
      keywords: ['tts', 'voice', 'speech', 'edge', 'free'],
    },
    {
      id: 'tts-xiaomi',
      label: 'TTS: Switch to Xiaomi Mimo',
      action: () => actions.onTtsProviderChange('xiaomi' as TTSProvider),
      category: 'voice',
      keywords: ['tts', 'voice', 'speech', 'xiaomi', 'mimo'],
    },
    {
      id: 'toggle-wake-word',
      label: 'Toggle wake word',
      action: actions.onToggleWakeWord,
      category: 'voice',
      keywords: ['wake', 'voice', 'microphone', 'hey'],
    },
    // View commands: Desk and Chat stay when kanban is hidden; navigation sorts just before the kanban group
    ...(actions.onSetViewMode ? [
      {
        id: 'open-attention',
        label: 'Go to Desk',
        action: () => actions.onSetViewMode!('attention'),
        category: 'navigation' as const,
        // 'go to attention' keeps the page's former name findable, as a whole query.
        keywords: ['desk', 'attention', 'go to attention', 'brief', 'inbox', 'needs', 'home', 'view'],
      },
      ...(actions.onOpenToday ? [{
        id: 'open-today',
        label: 'Go to Today',
        action: actions.onOpenToday,
        category: 'navigation' as const,
        keywords: ['today', 'day', 'digest', 'done', 'summary', 'desk', 'attention', 'view'],
      }] : []),
      {
        id: 'open-chat',
        label: 'Open chat view',
        action: () => actions.onSetViewMode!('chat'),
        category: 'navigation' as const,
        keywords: ['chat', 'conversation', 'view'],
      },
    ] : []),
    ...(actions.onSetViewMode && actions.canShowModels ? [{
      id: 'open-models',
      label: 'Open models view',
      action: () => actions.onSetViewMode!('models'),
      category: 'navigation' as const,
      keywords: ['models', 'effort', 'thinking', 'default model', 'subagents', 'crons', 'view'],
    }] : []),
    // Kanban commands
    ...(actions.onSetViewMode && actions.canShowKanban !== false ? [
      {
        id: 'open-kanban',
        label: 'Open tasks view',
        action: () => actions.onSetViewMode!('kanban'),
        category: 'kanban' as const,
        keywords: ['kanban', 'board', 'tasks', 'view'],
      },
      ...(actions.onCreateTask ? [{
        id: 'create-kanban-task',
        label: 'Create task',
        action: actions.onCreateTask,
        category: 'kanban' as const,
        keywords: ['kanban', 'task', 'create', 'new', 'add'],
      }] : []),
    ] : []),
    ...themeCommands,
    ...fontCommands,
  ];
}

const CATEGORY_ORDER: Record<string, number> = {
  sessions: 0,
  actions: 1,
  navigation: 2,
  kanban: 3,
  settings: 4,
  appearance: 5,
  voice: 6,
};

/** Build dynamic command-palette entries for jumping to a live session. */
export function createSessionCommands(
  sessions: Session[],
  currentSessionKey: string,
  agentName: string,
  onSelectSession: (sessionKey: string) => void,
): Command[] {
  return sessions.map((session) => {
    const sessionKey = getSessionKey(session);
    const displayLabel = getSessionDisplayLabel(session, agentName);
    const rootAgentId = getRootAgentId(sessionKey);

    const rawKeywords = [
      displayLabel,
      session.label,
      session.displayName,
      session.identityName,
      rootAgentId,
      sessionKey,
    ];
    const keywords = Array.from(
      new Set(
        rawKeywords
          .map((k) => (typeof k === 'string' ? k.trim() : ''))
          .filter((k) => k.length > 0),
      ),
    );

    return {
      id: `session-${sessionKey}`,
      label: displayLabel,
      action: () => onSelectSession(sessionKey),
      category: 'sessions' as const,
      keywords,
      isActive: sessionKey === currentSessionKey,
    };
  });
}

/** One command per agent to change what it runs on: its settings in the Models view. */
export function createModelCommands(agents: ReadonlyArray<{ id: string; name: string }>, onOpenModels: (agentId: string) => void): Command[] {
  return agents.map(({ id, name }) => ({
    id: `models-${id}`,
    label: `Set model and effort: ${name}`,
    action: () => onOpenModels(id),
    category: 'navigation' as const,
    keywords: ['model', 'effort', 'thinking', name, id],
  }));
}

/** Previous agent and Next agent, which Cmd+Up and Cmd+Down also run. */
export function createAgentSwitchCommands(onPreviousAgent: () => void, onNextAgent: () => void): Command[] {
  return [
    {
      id: 'previous-agent',
      label: 'Previous agent',
      shortcut: '⌘↑',
      action: onPreviousAgent,
      category: 'navigation',
      keywords: ['agent', 'switch', 'up', 'previous'],
    },
    {
      id: 'next-agent',
      label: 'Next agent',
      shortcut: '⌘↓',
      action: onNextAgent,
      category: 'navigation',
      keywords: ['agent', 'switch', 'down', 'next'],
    },
  ];
}

/** Filter commands by fuzzy-matching against a search query. */
export function filterCommands(commands: Command[], query: string): Command[] {
  const candidates = query.trim()
    ? commands.filter(cmd => {
        const q = query.toLowerCase();
        if (cmd.label.toLowerCase().includes(q)) return true;
        if (cmd.keywords?.some(k => k.toLowerCase().includes(q))) return true;
        return false;
      })
    : [...commands];

  // Always sort by category order so display order matches flat index.
  // Copy first so we never mutate the caller's array on the empty-query path.
  return candidates.sort((a, b) => {
    const orderA = CATEGORY_ORDER[a.category || 'actions'] ?? 99;
    const orderB = CATEGORY_ORDER[b.category || 'actions'] ?? 99;
    return orderA - orderB;
  });
}
