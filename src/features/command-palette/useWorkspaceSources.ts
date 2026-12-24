import { useEffect, useState } from 'react';
import { BOARD_TASKS, taskReads } from '@/features/kanban/lib/boardReads';
import { capitalized, joinWords } from '@/lib/text/lists';
import type { KanbanTask } from '@/features/kanban/types';
import type { WorkspaceSearch } from './workspaceResults';

interface PathListing {
  paths: string[];
  scope: 'workspace' | 'top-level';
  truncated: boolean;
}

export interface Sources {
  files?: PathListing | 'denied' | 'unavailable';
  tasks?: KanbanTask[] | 'unavailable';
}

async function readPaths(agent: string, signal: AbortSignal): Promise<Sources['files']> {
  const res = await fetch('/api/files/paths?' + new URLSearchParams({ agentId: agent }), { signal, cache: 'no-store' });
  if (res.status === 401 || res.status === 403) return 'denied';
  if (!res.ok) return 'unavailable';
  const data = await res.json();
  if (!data?.ok || !['workspace', 'top-level'].includes(data.scope) ||
      !Array.isArray(data.paths) || !data.paths.every((path: unknown) => typeof path === 'string'
        && path.split('/').every(part => part && !part.startsWith('.')))) return 'unavailable';
  return data;
}

// Fetch once per open search and keep observing shared board updates.
// Only the initial reads have a deadline.
export function useWorkspaceSources(source?: WorkspaceSearch): Sources | undefined {
  const agent = source?.agent;
  const room = source?.room;
  const tasks = source?.showTasks;
  const key = agent && JSON.stringify([agent, room, tasks]);
  const [snapshot, setSnapshot] = useState<{ key?: string; rows: Sources }>({ rows: {} });
  if (snapshot.key !== key) setSnapshot({ key, rows: {} });

  useEffect(() => {
    if (!agent || !key) return;
    const controller = new AbortController();
    const { signal } = controller;
    const publish = (patch: Sources) => {
      setSnapshot(prev => {
        if (prev.key !== key || (patch.tasks && prev.rows.tasks === patch.tasks)) return prev;
        return { key, rows: { ...prev.rows, ...patch } };
      });
    };
    const finishRead = (patch: Sources) => {
      if (!signal.aborted) publish(patch);
    };
    let dispose: (() => void) | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const start = setTimeout(() => {
      void readPaths(agent, signal).then(files => finishRead({ files }), () => finishRead({ files: 'unavailable' }));
      if (tasks) {
        dispose = taskReads.observe(BOARD_TASKS, rows => publish({ tasks: rows }), { notifyOnUnchanged: true });
        void taskReads.read(BOARD_TASKS, signal).then(rows => finishRead({ tasks: rows }), () => finishRead({ tasks: 'unavailable' }));
      }
      deadline = setTimeout(() => {
        controller.abort();
        setSnapshot(prev => prev.key === key ? { key, rows: {
          files: prev.rows.files ?? 'unavailable',
          tasks: prev.rows.tasks ?? 'unavailable',
        } } : prev);
      }, 10_000);
    }, 200);
    return () => {
      clearTimeout(start);
      clearTimeout(deadline);
      controller.abort();
      dispose?.();
    };
  }, [agent, key, tasks]);

  return key && key === snapshot.key ? snapshot.rows : undefined;
}

/** What a search goes through, what is still being read, and what cannot be: "Chats, messages in this one, files and memory." */
export function coverage(source: WorkspaceSearch, rows: Sources): string {
  const { files, tasks } = rows;
  const found = ['chats'];
  const waiting: string[] = [];
  const closed: string[] = [];
  if (source.history) found.push(source.history.more ? 'recent messages in this one' : 'messages in this one');

  if (!files) waiting.push('files');
  else if (files === 'denied') closed.push('Files');
  else if (files === 'unavailable') found.push('files that are open or were listed');
  else found.push((files.scope === 'top-level' ? 'files at the top level' : 'files') + (files.truncated ? ' (not all)' : ''));

  if (source.memoriesFailed) closed.push('Memory');
  else (source.memoriesLoading ? waiting : found).push('memory');

  if (source.showTasks) {
    if (!tasks) waiting.push('tasks');
    else if (tasks === 'unavailable') closed.push('Tasks');
    else found.push('task titles');
  }
  return [
    `${capitalized(joinWords(found))}.`,
    waiting.length > 0 && `Still reading ${joinWords(waiting)}.`,
    ...closed.map((name) => `${name} cannot be read.`),
  ].filter(Boolean).join(' ');
}
