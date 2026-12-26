export type SlashCommandCategory = 'session' | 'status' | 'model' | 'subagents' | 'config' | 'tools';

export interface SlashCommandOption {
  command: string;
  description: string;
  keywords: string[];
  category: SlashCommandCategory;
  argumentHint?: string;
}

export const CATEGORY_LABELS: Record<SlashCommandCategory, string> = {
  session: 'Session',
  status: 'Status & Info',
  model: 'Model & Options',
  subagents: 'Subagents',
  config: 'Config',
  tools: 'Tools & Actions',
};

const CATEGORY_ORDER: Record<SlashCommandCategory, number> = {
  session: 0,
  status: 1,
  model: 2,
  subagents: 3,
  config: 4,
  tools: 5,
};

const SLASH_COMMANDS: SlashCommandOption[] = [
  // Session management
  { command: '/new', description: 'Start a new session', keywords: ['new', 'session', 'create'], category: 'session' },
  { command: '/reset', description: 'Reset the current session', keywords: ['reset', 'clear', 'fresh'], category: 'session' },
  { command: '/compact', description: 'Compact the session context', keywords: ['compact', 'context', 'memory'], category: 'session' },
  { command: '/session', description: 'Manage session-level settings', keywords: ['session', 'idle', 'max-age'], category: 'session', argumentHint: '[setting] [value]' },
  { command: '/stop', description: 'Stop the current run', keywords: ['stop', 'cancel', 'abort'], category: 'session' },

  // Status & info
  { command: '/status', description: 'Show current status', keywords: ['status', 'info', 'state'], category: 'status' },
  { command: '/help', description: 'Show available commands', keywords: ['help', 'docs', 'usage'], category: 'status' },
  { command: '/commands', description: 'List all slash commands', keywords: ['commands', 'list', 'all'], category: 'status' },
  { command: '/tools', description: 'List available runtime tools', keywords: ['tools', 'functions', 'capabilities'], category: 'status' },
  { command: '/whoami', description: 'Show your sender id', keywords: ['whoami', 'id', 'identity'], category: 'status' },
  { command: '/context', description: 'Explain how context is built', keywords: ['context', 'explain', 'prompt'], category: 'status' },
  { command: '/usage', description: 'Usage footer or cost summary', keywords: ['usage', 'tokens', 'cost'], category: 'status' },
  { command: '/tasks', description: 'List background tasks', keywords: ['tasks', 'background', 'jobs'], category: 'status' },

  // Model & options
  { command: '/model', description: 'Show or set the model', keywords: ['model', 'engine', 'llm'], category: 'model', argumentHint: '[model]' },
  { command: '/models', description: 'List model providers or models', keywords: ['models', 'providers', 'available'], category: 'model' },
  { command: '/think', description: 'Set thinking level', keywords: ['think', 'thinking', 'reasoning', 't'], category: 'model', argumentHint: '[level]' },
  { command: '/verbose', description: 'Toggle verbose mode', keywords: ['verbose', 'v', 'detail'], category: 'model' },
  { command: '/fast', description: 'Toggle fast mode', keywords: ['fast', 'speed', 'quick'], category: 'model' },
  { command: '/reasoning', description: 'Toggle reasoning visibility', keywords: ['reasoning', 'reason', 'stream'], category: 'model' },
  { command: '/elevated', description: 'Toggle elevated mode', keywords: ['elevated', 'elev', 'permissions'], category: 'model' },
  { command: '/exec', description: 'Set exec defaults', keywords: ['exec', 'sandbox', 'gateway', 'node'], category: 'model', argumentHint: '[option] [value]' },

  // Subagents & management
  { command: '/subagents', description: 'List, kill, log, spawn subagents', keywords: ['subagents', 'spawn', 'kill', 'log'], category: 'subagents' },
  { command: '/acp', description: 'Manage ACP sessions', keywords: ['acp', 'spawn', 'cancel', 'steer'], category: 'subagents', argumentHint: '[action] [id]' },
  { command: '/agents', description: 'List thread-bound agents', keywords: ['agents', 'list', 'bound'], category: 'subagents' },
  { command: '/kill', description: 'Kill a running subagent', keywords: ['kill', 'stop', 'terminate'], category: 'subagents', argumentHint: '[id]' },
  { command: '/steer', description: 'Send guidance to a running subagent', keywords: ['steer', 'tell', 'guide'], category: 'subagents', argumentHint: '[id] [message]' },
  { command: '/focus', description: 'Bind thread to a session target', keywords: ['focus', 'bind', 'target'], category: 'subagents', argumentHint: '[target]' },
  { command: '/unfocus', description: 'Remove thread binding', keywords: ['unfocus', 'unbind', 'release'], category: 'subagents' },

  // Config & management
  { command: '/config', description: 'Show or set config values', keywords: ['config', 'settings', 'get', 'set'], category: 'config', argumentHint: '[key] [value]' },
  { command: '/mcp', description: 'Show or set MCP servers', keywords: ['mcp', 'servers', 'tools'], category: 'config', argumentHint: '[server]' },
  { command: '/plugins', description: 'List, enable, or disable plugins', keywords: ['plugins', 'plugin', 'enable', 'disable'], category: 'config', argumentHint: '[action] [plugin]' },
  { command: '/debug', description: 'Set runtime debug overrides', keywords: ['debug', 'overrides', 'verbose'], category: 'config', argumentHint: '[key] [value]' },
  { command: '/approve', description: 'Approve or deny exec requests', keywords: ['approve', 'deny', 'allow'], category: 'config', argumentHint: '[id]' },
  { command: '/allowlist', description: 'List/add/remove allowlist entries', keywords: ['allowlist', 'whitelist', 'permissions'], category: 'config', argumentHint: '[action] [entry]' },
  { command: '/activation', description: 'Set group activation mode', keywords: ['activation', 'mention', 'always'], category: 'config', argumentHint: '[mode]' },
  { command: '/send', description: 'Set send policy', keywords: ['send', 'policy', 'inherit'], category: 'config', argumentHint: '[policy]' },
  { command: '/queue', description: 'Adjust queue settings', keywords: ['queue', 'debounce', 'cap', 'drop'], category: 'config', argumentHint: '[setting] [value]' },

  // Tools & actions
  { command: '/skill', description: 'Run a skill by name', keywords: ['skill', 'run', 'execute'], category: 'tools', argumentHint: '[skill]' },
  { command: '/btw', description: 'Ask side question without context change', keywords: ['btw', 'side', 'question'], category: 'tools', argumentHint: '[question]' },
  { command: '/export', description: 'Export session to HTML file', keywords: ['export', 'session', 'html'], category: 'tools' },
  { command: '/tts', description: 'Control text-to-speech', keywords: ['tts', 'voice', 'speech', 'audio'], category: 'tools', argumentHint: '[action]' },
  { command: '/bash', description: 'Run host shell commands', keywords: ['bash', 'shell', 'command'], category: 'tools', argumentHint: '[command]' },
  { command: '/restart', description: 'Restart OpenClaw', keywords: ['restart', 'reload', 'refresh'], category: 'tools' },
];

/** Where the command ends and what belongs to it begins. */
export function slashTokenEnd(text: string): number {
  const separator = text.search(/\s/);
  return separator === -1 ? text.length : separator;
}

/** What stands before the cursor of a command being written, or null. */
export function getSlashCommandQuery(text: string, cursor: number): string | null {
  if (!text.startsWith('/') || cursor > slashTokenEnd(text)) return null;
  const query = text.slice(0, cursor).trim().toLowerCase();
  return query.startsWith('/') ? query : null;
}

export function filterSlashCommands(query: string | null): SlashCommandOption[] {
  if (!query) return [];
  return SLASH_COMMANDS.filter((option) => {
    if (option.command.startsWith(query)) return true;
    return option.keywords.some((keyword) => keyword.startsWith(query.slice(1)));
  });
}

const SLASH_COMMAND_NAMES = new Set(SLASH_COMMANDS.map((option) => option.command));

/** Whether a word like `/model` names a command the gateway knows. */
export function isKnownSlashCommand(command: string): boolean {
  return SLASH_COMMAND_NAMES.has(command);
}

/** The commands by category, in the order of the list. */
export function groupSlashCommands(commands: SlashCommandOption[]): Map<SlashCommandCategory, SlashCommandOption[]> {
  const grouped = new Map<SlashCommandCategory, SlashCommandOption[]>();
  for (const cmd of commands) {
    const existing = grouped.get(cmd.category) || [];
    existing.push(cmd);
    grouped.set(cmd.category, existing);
  }
  const sorted = new Map<SlashCommandCategory, SlashCommandOption[]>();
  const categories = [...grouped.keys()].sort((a, b) => CATEGORY_ORDER[a] - CATEGORY_ORDER[b]);
  for (const cat of categories) {
    sorted.set(cat, grouped.get(cat)!);
  }
  return sorted;
}
