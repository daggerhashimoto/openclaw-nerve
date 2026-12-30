import { useEffect, useMemo, useRef, useState } from 'react';
import type { KanbanTask } from '../types';
import type { UpdateTaskPayload } from '../lib/taskRequests';
import { localDagCards } from '../lib/localDag';
import { inferDeps, type InferredDep } from '../lib/workboardDeps';

const STORE = 'nerve.kanban.autoLink.applied';
const ENABLED = 'nerve.kanban.autoLink.enabled';

function loadApplied(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(STORE) ?? '[]') as string[]); } catch { return new Set(); }
}

/**
 * Infers dependencies between local Nerve tasks from their text. The graph always shows them
 * dashed; while Auto-link is on they are written as prerequisites on tasks still in the backlog.
 * Each pair is written once: if someone removes it later it stays removed.
 */
export function useLocalAutoLink(tasks: readonly KanbanTask[], update: (id: string, payload: UpdateTaskPayload) => Promise<unknown>) {
  const [enabled, setEnabledState] = useState(() => localStorage.getItem(ENABLED) === 'on');
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const deps: InferredDep[] = useMemo(() => inferDeps(localDagCards(tasks)), [tasks]);

  useEffect(() => {
    if (!enabled || busy.current || !deps.length) return;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const applied = loadApplied();
    const patches = new Map<string, { task: KanbanTask; ids: string[]; fresh: string[] }>();
    for (const dep of deps) {
      const task = byId.get(dep.to), parent = byId.get(dep.from);
      if (!task || !parent || task.status !== 'backlog' || parent.status === 'done') continue;
      if (applied.has(dep.from + '>' + dep.to)) continue;
      const patch = patches.get(task.id) ?? { task, ids: [...(task.prerequisiteIds ?? [])], fresh: [] };
      if (patch.ids.includes(dep.from) || patch.ids.length >= 50) continue;
      patch.ids.push(dep.from);
      patch.fresh.push(dep.from);
      patches.set(task.id, patch);
    }
    if (!patches.size) return;
    busy.current = true;
    void (async () => {
      try {
        for (const { task, ids, fresh } of patches.values()) {
          await update(task.id, { version: task.version, prerequisiteIds: ids });
          for (const from of fresh) applied.add(from + '>' + task.id);
          localStorage.setItem(STORE, JSON.stringify([...applied].slice(-2000)));
        }
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        busy.current = false;
      }
    })();
  }, [enabled, deps, tasks, update]);

  const setEnabled = (on: boolean) => {
    localStorage.setItem(ENABLED, on ? 'on' : 'off');
    setEnabledState(on);
  };
  return { deps, enabled, setEnabled, error };
}
