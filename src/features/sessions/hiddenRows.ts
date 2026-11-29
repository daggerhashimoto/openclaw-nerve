import { useSyncExternalStore } from 'react';
import { getSessionType } from './sessionKeys';
import type { TreeNode } from './sessionTree';

/**
 * Rows the operator hid from the agents column: every subagent, chats from a messaging app
 * such as Telegram, every cron, or chosen crons.
 *
 * Kept per browser in localStorage, like pins. Hiding only trims the agents column: Attention,
 * Today and the Crons tab still see every session, so a failing cron still reaches Attention.
 */
export const HIDDEN_ROWS_STORAGE_KEY = 'nerve:agentsHidden';

export interface HiddenRows {
  subagents: boolean;
  /** Messaging apps whose chats are hidden, by the name in the session key ("telegram"). */
  channels: readonly string[];
  /** Every cron and its runs, also crons made later. */
  crons: boolean;
  /** Cron session keys hidden one by one. */
  cronKeys: readonly string[];
}

export const NOTHING_HIDDEN: HiddenRows = { subagents: false, channels: [], crons: false, cronKeys: [] };

export function anythingHidden(hidden: HiddenRows): boolean {
  return hidden.subagents || hidden.channels.length > 0 || hidden.crons || hidden.cronKeys.length > 0;
}

/** Parse a stored value; anything malformed reads as nothing hidden. */
export function parseHiddenRows(raw: string | null): HiddenRows {
  if (!raw) return NOTHING_HIDDEN;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NOTHING_HIDDEN;
  }
  if (!parsed || typeof parsed !== 'object') return NOTHING_HIDDEN;
  const value = parsed as Record<string, unknown>;
  const strings = (list: unknown): string[] => (Array.isArray(list)
    ? list.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []);
  return {
    subagents: value.subagents === true,
    channels: strings(value.channels),
    crons: value.crons === true,
    cronKeys: strings(value.cronKeys),
  };
}

const CHAT_RE = /^agent:[^:]+:([^:]+):(?:[^:]+:)*(?:direct|channel|group):.+$/;
const NOT_A_CHANNEL = new Set(['main', 'subagent', 'cron', 'direct', 'channel', 'group']);

/** The messaging app a chat came in through: `agent:main:telegram:tuna:direct:42` is "telegram". */
export function chatChannelOf(sessionKey: string): string | null {
  const channel = sessionKey.match(CHAT_RE)?.[1];
  return channel && !NOT_A_CHANNEL.has(channel) ? channel : null;
}

/** The cron a run belongs to: `agent:a:cron:job:run:x` runs under `agent:a:cron:job`. */
function cronOfRun(sessionKey: string): string {
  const at = sessionKey.indexOf(':run:');
  return at === -1 ? sessionKey : sessionKey.slice(0, at);
}

/** True when the operator's choice hides this row (and so everything under it). */
export function isHiddenRow(sessionKey: string, hidden: HiddenRows): boolean {
  const type = getSessionType(sessionKey);
  if (type === 'subagent') return hidden.subagents;
  if (type === 'cron') return hidden.crons || hidden.cronKeys.includes(sessionKey);
  if (type === 'cron-run') return hidden.crons || hidden.cronKeys.includes(cronOfRun(sessionKey));
  const channel = chatChannelOf(sessionKey);
  return channel !== null && hidden.channels.includes(channel);
}

function countRows(node: TreeNode): number {
  return node.children.reduce((total, child) => total + countRows(child), 1);
}

/** Keys of the open session and every row above it, so the open room never leaves the column. */
function pathTo(nodes: TreeNode[], key: string | undefined): Set<string> {
  const path = new Set<string>();
  if (!key) return path;
  const walk = (list: TreeNode[]): boolean => {
    for (const node of list) {
      if (node.key === key || walk(node.children)) {
        path.add(node.key);
        return true;
      }
    }
    return false;
  };
  walk(nodes);
  return path;
}

/**
 * The tree without hidden rows and what sits under them, and how many rows that took out.
 * The open session and the rows above it stay, so a cron or subagent opened from Attention
 * still shows as the open row. With nothing hidden the same tree comes back.
 */
export function pruneHiddenRows(
  roots: TreeNode[],
  hidden: HiddenRows,
  openKey?: string,
): { visible: TreeNode[]; hiddenCount: number } {
  if (!anythingHidden(hidden)) return { visible: roots, hiddenCount: 0 };
  const keep = pathTo(roots, openKey);
  let hiddenCount = 0;
  const prune = (nodes: TreeNode[]): TreeNode[] => {
    const out: TreeNode[] = [];
    for (const node of nodes) {
      if (isHiddenRow(node.key, hidden) && !keep.has(node.key)) {
        hiddenCount += countRows(node);
        continue;
      }
      const children = prune(node.children);
      out.push(children.length === node.children.length && children.every((child, i) => child === node.children[i])
        ? node
        : { ...node, children });
    }
    return out;
  };
  return { visible: prune(roots), hiddenCount };
}

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem'>;

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function loadHiddenRows(storage: ReadableStorage | undefined = browserStorage()): HiddenRows {
  if (!storage) return NOTHING_HIDDEN;
  try {
    return parseHiddenRows(storage.getItem(HIDDEN_ROWS_STORAGE_KEY));
  } catch {
    return NOTHING_HIDDEN;
  }
}

function saveHiddenRows(hidden: HiddenRows, storage: WritableStorage | undefined = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(HIDDEN_ROWS_STORAGE_KEY, JSON.stringify(hidden));
  } catch {
    // Full or disabled storage: the choice still holds for this page.
  }
}

// One store for the page, so the desktop column and the compact one agree.
let current: HiddenRows | null = null;
let followingOtherTabs = false;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function handleStorage(event: StorageEvent): void {
  if (event.key !== HIDDEN_ROWS_STORAGE_KEY && event.key !== null) return;
  current = loadHiddenRows();
  notify();
}

function getHiddenRows(): HiddenRows {
  if (current === null) {
    current = loadHiddenRows();
    if (!followingOtherTabs && typeof window !== 'undefined') {
      window.addEventListener('storage', handleStorage);
      followingOtherTabs = true;
    }
  }
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setHiddenRows(next: HiddenRows): void {
  current = next;
  saveHiddenRows(next);
  notify();
}

/** Test hook: drop the in-memory copy, so the next read comes from storage as on a page load. */
export function resetHiddenRowsCache(): void {
  current = null;
}

/** What the operator hid from the agents column, and the setter the hide dialog calls. */
export function useHiddenRows(): [HiddenRows, (next: HiddenRows) => void] {
  const hidden = useSyncExternalStore(subscribe, getHiddenRows, getHiddenRows);
  return [hidden, setHiddenRows];
}
