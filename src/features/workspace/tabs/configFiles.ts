/**
 * The files that make an agent who it is: what each is called, what it is for, and in which part of
 * the index it stands.
 */

export interface ConfigFile {
  /** What the server calls it: `GET /api/workspace/:key`. */
  key: string;
  name: string;
  /** One line on what it is for. */
  about: (agent: string) => string;
}

export const CONFIG_GROUPS: readonly { title: string; files: readonly ConfigFile[] }[] = [
  {
    title: 'Who it is',
    files: [
      { key: 'soul', name: 'SOUL.md', about: (agent) => `How ${agent} works and sounds` },
      { key: 'identity', name: 'IDENTITY.md', about: () => 'Its name, its role, its voice' },
    ],
  },
  {
    title: 'What it knows',
    files: [
      { key: 'user', name: 'USER.md', about: () => 'Who you are and how you like to work' },
      { key: 'tools', name: 'TOOLS.md', about: () => 'Notes on the tools and machines here' },
    ],
  },
  {
    title: 'How it works',
    files: [
      { key: 'agents', name: 'AGENTS.md', about: () => 'Its working rules' },
      { key: 'heartbeat', name: 'HEARTBEAT.md', about: () => 'What to look at when nobody asks' },
    ],
  },
  {
    title: 'In the chat',
    files: [
      { key: 'chatPathLinks', name: 'CHAT_PATH_LINKS.json', about: () => 'Which paths in a message become links' },
    ],
  },
];

export const CONFIG_FILES: readonly ConfigFile[] = CONFIG_GROUPS.flatMap((group) => group.files);

export function configFile(key: string): ConfigFile | undefined {
  return CONFIG_FILES.find((file) => file.key === key);
}

/** Where the unsaved text of a file is kept. */
export function configDraftKind(key: string): string {
  return `config-editor:${key}`;
}

// ─── Pages ───

/** A page of the tab. It says whose it is, so it stays that agent's when another chat opens. */
export type ConfigPage = { kind: 'file' | 'edit'; key: string; agentId: string } | { kind: 'skills'; agentId: string };

export function configPageId(page: ConfigPage): string {
  return page.kind === 'skills' ? `skills@${page.agentId}` : `${page.kind}:${page.key}@${page.agentId}`;
}

/** What a page id names, or null when it names nothing there is. */
export function readConfigPage(id: string | null): ConfigPage | null {
  const [, kind, key, agentId] = /^(file|edit|skills)(?::(\w+))?@(.+)$/.exec(id ?? '') ?? [];
  if (kind === 'skills') return key === undefined ? { kind, agentId } : null;
  if ((kind !== 'file' && kind !== 'edit') || !configFile(key)) return null;
  return { kind, key, agentId };
}
