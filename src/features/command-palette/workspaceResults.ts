import type { ChatMsg } from '@/features/chat/types';
import { holdsQuery } from '@/features/chat/useMessageSearch';
import { loadedTree, type TreeSnapshot } from '@/features/file-browser/hooks/useFileTree';
import { isRawAssetFile } from '@/features/file-browser/utils/fileTypes';
import type { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import { taskReads } from '@/features/kanban/lib/boardReads';
import type { TreeEntry } from '@/features/file-browser/types';
import type { KanbanTask } from '@/features/kanban/types';
import { getRootAgentSessionKey } from '@/features/sessions/sessionKeys';
import type { Memory } from '@/types';
import type { Sources } from './useWorkspaceSources';
import type { Command } from './types';
import { filterCommands } from './commands';

export interface SearchScope {
  agent: string;
  room: string;
  visibleRooms: Set<string>;
  messages: ChatMsg[];
  memories: Memory[];
  paths: string[];
  tasks?: readonly KanbanTask[];
  onMessage: (message: ChatMsg, query: string) => void;
  onMemory: (item: Memory) => void;
  onPath: (path: string) => void;
  onTask: (id: string) => void;
}

export interface WorkspaceSearch extends Omit<SearchScope, 'paths' | 'tasks'> {
  tree: RecentWorkspaces<TreeSnapshot>;
  openPaths: string[];
  loadedEntries?: TreeEntry[];
  loadedTasks?: readonly KanbanTask[];
  showTasks: boolean;
  memoriesFailed?: boolean;
  memoriesLoading?: boolean;
  history?: { more: boolean; state: 'idle' | 'loading' | 'error'; read: () => boolean };
}

export function searchLoaded(commands: Command[], input: string, source: WorkspaceSearch, rows?: Sources) {
  const searching = !!input.trim();
  let tasks: readonly KanbanTask[] | undefined;
  if (searching && source.showTasks && rows?.tasks !== 'unavailable') {
    tasks = source.loadedTasks ?? taskReads.loadedRows();
    if (rows?.tasks) {
      // The full board determines membership. A filtered view may have a
      // fresher revision but must never bring back a deleted task.
      const ids = new Set(rows.tasks.map(task => task.id));
      tasks = [...tasks.filter(task => ids.has(task.id)), ...rows.tasks];
    }
  }
  return workspaceResults(commands, input, {
    ...source,
    memories: source.memoriesFailed ? [] : source.memories,
    paths: searching && rows?.files !== 'denied' ? [
      ...visiblePaths(source.loadedEntries ?? loadedTree(source.tree, source.agent), source.openPaths),
      ...(typeof rows?.files === 'object' ? rows.files.paths : []),
    ] : [],
    tasks,
  });
}

export function visiblePaths(tree: TreeEntry[], open: string[]) {
  const paths = new Set(open.filter(path => !path.split('/').some(segment => segment.startsWith('.'))));
  function visit(entries: TreeEntry[]) {
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.type === 'file') {
        if (!entry.binary || isRawAssetFile(entry.name)) paths.add(entry.path);
      } else if (entry.children) visit(entry.children);
    }
  }
  visit(tree);
  return [...paths];
}

// The background reader and filtered board can overlap. A recreated task
// starts at version one, so compare creation times before comparing revisions.
function currentTasks(tasks: readonly KanbanTask[]) {
  const current = new Map<string, KanbanTask>();
  for (const task of tasks) {
    const old = current.get(task.id);
    if (old) {
      const order = task.createdAt - old.createdAt
        || (task.creationId === old.creationId ? task.version - old.version : 0)
        || task.updatedAt - old.updatedAt;
      if (order < 0) continue;
    }
    current.set(task.id, task);
  }
  return current.values();
}

// Anonymous message records still need stable identity if a preceding row arrives.
// Nothing from a query, message or memory is persisted in a recent-search list.
const ids = new WeakMap<object, number>();
let nextId = 0;
function identity(value: object) {
  if (!ids.has(value)) ids.set(value, ++nextId);
  return ids.get(value);
}

function matchOffset(text: string, term: string) {
  const lower = text.toLowerCase();
  const match = lower.indexOf(term);
  if (lower.length === text.length || match <= 0) return match;

  // Lowercasing can expand one character (İ becomes i plus a combining dot).
  // Walk only the prefix, in UTF-16 offsets like indexOf and slice.
  let original = 0;
  let folded = 0;
  for (const char of text) {
    folded += char.toLowerCase().length;
    if (folded > match) break;
    original += char.length;
  }
  return original;
}

function excerpt(text: string, term: string) {
  const start = Math.max(0, matchOffset(text, term) - 32);
  return (start ? '…' : '') + text.slice(start, start + 130).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim() + (text.length > start + 130 ? '…' : '');
}

export function workspaceResults(commands: Command[], input: string, scope: SearchScope, extra: Command[] = []) {
  const query = input.trim();
  const term = query.toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(term);
  const exact = (s: string) => s.trim().toLowerCase() === term;
  const groups = new Map<string, Command[]>();
  const seen = new Set<string>();
  function add(row: Command) {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const group = (row.exact || exact(row.label)) && term ? 'exact' : row.category ?? 'actions';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(group === 'exact' ? { ...row, exact: true } : row);
  }

  for (const row of filterCommands(commands, query)) {
    if (row.category !== 'sessions') {
      add(row);
      continue;
    }
    const key = row.id.slice('session-'.length);
    if (!scope.visibleRooms.has(key)) continue;
    const root = getRootAgentSessionKey(key) === key;
    const destination = key.replace(/^agent:/, '').replace(/:main$/, '').replaceAll(':', ' / ');
    add({ ...row, category: root ? 'agents' : 'sessions', detail: (root ? 'Agent' : 'Chat') + ', ' + destination });
  }
  if (term && scope.agent) {
    for (let i = scope.messages.length - 1; i >= 0; i--) {
      const m = scope.messages[i];
      if (!holdsQuery(m, term)) continue;
      add({
        id: 'message-' + scope.room + '-' + (m.msgId ?? m.tempId ?? identity(m)),
        label: matches(m.rawText) ? excerpt(m.rawText, term) : 'Found in what a tool gave back',
        category: 'messages', detail: 'This chat, ' + (m.role === 'user' ? 'from you' : m.role === 'assistant' ? 'from the agent' : m.role),
        action: () => scope.onMessage(m, query),
      });
    }
    for (const path of scope.paths) {
      if (matches(path)) add({
        id: 'path-' + path, label: path.split('/').at(-1)!, category: 'paths',
        detail: 'File, ' + path, exact: exact(path), action: () => scope.onPath(path),
      });
    }
    for (const memory of scope.memories) {
      if (!matches(memory.text)) continue;
      add({
        // Polling recreates each object. Use the same fields as the memory viewer
        // so a refresh preserves selection but a changed item cannot take its place.
        id: 'memory-' + JSON.stringify([scope.agent, memory.type, memory.date, memory.text]),
        label: excerpt(memory.text, term), category: 'memories',
        detail: 'Memory, ' + (memory.date ?? scope.agent), action: () => scope.onMemory(memory),
      });
    }
  }
  if (term) {
    for (const task of currentTasks(scope.tasks ?? [])) {
      if (matches(task.title)) add({
        id: 'task-' + JSON.stringify([task.id, task.creationId ?? task.createdAt]), label: task.title, category: 'tasks',
        detail: 'On the board, ' + (task.status === 'todo' ? 'to do' : task.status.replace(/-/g, ' ')), action: () => scope.onTask(task.id),
      });
    }
    extra.forEach(add);
  }
  const first = groups.get('exact') ?? [];
  groups.delete('exact');
  return [...first, ...[...groups.values()].flat()];
}
