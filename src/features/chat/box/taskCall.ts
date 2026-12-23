/**
 * The two answers to a finished task, as the chat of its run gives them. The board has its own
 * module for what a move does; this file is the one place that calls the routes for the chat.
 */
import type { KanbanTask } from '@/features/kanban/types';

type Answer = { ok: true; task: KanbanTask } | { ok: false; reason: string; status: number };

async function post(task: Pick<KanbanTask, 'id'>, action: string, body: object): Promise<Answer> {
  try {
    const response = await fetch(`/api/kanban/tasks/${encodeURIComponent(task.id)}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const answer = await response.json().catch(() => null) as (KanbanTask & { error?: string; details?: string }) | null;
    if (response.ok && answer) return { ok: true, task: answer };
    return { ok: false, status: response.status, reason: answer?.details || answer?.error || `HTTP ${response.status}` };
  } catch {
    return { ok: false, status: 0, reason: 'Nerve did not answer' };
  }
}

const sentence = (words: string) => (/[.!?]$/.test(words) ? words : `${words}.`);

/** The task goes to Done. Null when it did, otherwise why not. */
export async function approveTask(task: KanbanTask): Promise<string | null> {
  const answer = await post(task, 'approve', { version: task.version });
  return answer.ok ? null : `The task was not approved. ${sentence(answer.reason)}`;
}

/** The task goes back with a note, and its agent starts on it again. Null when the note is saved. */
export async function sendTaskBack(task: KanbanTask, note: string): Promise<string | null> {
  const returned = await post(task, 'reject', { version: task.version, note });
  if (!returned.ok) return `The task was not sent back. ${sentence(returned.reason)}`;
  // The rejection alone returns the card to To do, so a start follows. The note is safe by now.
  await post(task, 'execute', { version: returned.task.version, creationId: task.creationId ?? null });
  return null;
}
