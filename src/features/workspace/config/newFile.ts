/** What a file starts with when somebody creates it. */

import { createChatPathLinksTemplate, type ChatPathLinksSeedContext } from '@/features/chat/chatPathLinks';
import type { ConfigFile } from '../tabs/configFiles';

function browserPlatform(): ChatPathLinksSeedContext['platform'] {
  if (typeof navigator === 'undefined') return undefined;
  const platform = (navigator.platform || navigator.userAgent || '').toLowerCase();
  if (platform.includes('mac')) return 'macos';
  if (platform.includes('win')) return 'windows';
  if (platform.includes('linux') || platform.includes('x11')) return 'linux';
  return undefined;
}

/** The links file starts with the paths of this machine and this workspace. */
async function pathLinksOf(agentId: string): Promise<string> {
  const seed: ChatPathLinksSeedContext = {};
  const platform = browserPlatform();
  if (platform) seed.platform = platform;
  try {
    const response = await fetch(`/api/files/tree?${new URLSearchParams({ depth: '1', agentId })}`);
    const data = response.ok
      ? await response.json().catch(() => null) as { ok?: boolean; workspaceInfo?: { rootPath?: unknown } } | null
      : null;
    if (data?.ok && typeof data.workspaceInfo?.rootPath === 'string' && data.workspaceInfo.rootPath) {
      seed.workspaceRoot = data.workspaceInfo.rootPath;
    }
  } catch {
    // Without an answer it starts with the paths that every machine has
  }
  return createChatPathLinksTemplate(seed);
}

/**
 * Only a heading, and nothing that reads like an instruction: an agent would follow it, and a
 * HEARTBEAT.md with a line in it makes OpenClaw start a turn at every beat.
 */
export async function newFileText({ key, name }: ConfigFile, agentId: string): Promise<string> {
  if (key === 'chatPathLinks') return pathLinksOf(agentId);
  const title = name.replace(/\.md$/, '').toLowerCase();
  return `# ${title.charAt(0).toUpperCase()}${title.slice(1)}\n\n`;
}
