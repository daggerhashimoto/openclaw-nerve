/**
 * The rows of the Desk, from what waits and what failed. Pure.
 *
 * What stands large is the first of them. A row that was answered keeps its key, so the line that says so
 * stands in its place; a group that was taken at once leaves one line for all of it.
 */

import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { FailedAction, PendingAction } from '../deferredActions';
import { foldRows, type Fold } from '../folds';
import type { NativeApproval } from '../nativeApproval';
import type { AttentionItem } from '../types';
import { flagNavKey, type Flag } from './flags';

export type DeskRow =
  | { key: string; type: 'question'; prompt: QuestionPrompt; item: AttentionItem }
  | { key: string; type: 'item'; item: AttentionItem }
  | { key: string; type: 'group'; fold: Fold }
  | { key: string; type: 'said'; entry: PendingAction }
  | { key: string; type: 'failed'; failure: FailedAction }
  | { key: string; type: 'plugin'; plugin: NativeApproval; reload: () => void }
  | { key: string; type: 'flag'; flag: Flag };

interface RowsInput {
  questions: readonly { prompt: QuestionPrompt; item: AttentionItem }[];
  plugins: readonly { plugin: NativeApproval; reload: () => void }[];
  flags: readonly Flag[];
  /** Commands, reviews, proposals and questions from chats, in the board's order. */
  decide: readonly AttentionItem[];
  failing: readonly AttentionItem[];
  pendingOf: (key: string) => PendingAction | undefined;
  /** The key of what stands large, or stood large until it was answered. */
  first: string | undefined;
  /** Groups that stay together however few are left in them. */
  standing: ReadonlySet<string>;
}

/** An item as it stands: itself, or the line that says what was done. The items of a group share one line. */
function rowOf(item: AttentionItem, pendingOf: RowsInput['pendingOf'], said: Set<string>): DeskRow | null {
  const entry = pendingOf(item.key);
  if (!entry) return { key: item.key, type: 'item', item };
  if (said.has(entry.key)) return null;
  said.add(entry.key);
  return { key: entry.key, type: 'said', entry };
}

export function deskRows({ questions, plugins, flags, decide, failing, pendingOf, first, standing }: RowsInput): DeskRow[] {
  const said = new Set<string>();
  const top: DeskRow[] = [];
  const rest: DeskRow[] = [];
  const add = (row: DeskRow | null) => { if (row) (row.key === first ? top : rest).push(row); };

  for (const { prompt, item } of questions) {
    const entry = pendingOf(item.key);
    add(entry ? { key: item.key, type: 'said', entry } : { key: item.key, type: 'question', prompt, item });
  }
  const lead = decide.find(({ key }) => key === first) ?? failing.find(({ key }) => key === first);
  if (lead) add(rowOf(lead, pendingOf, said));
  for (const { plugin, reload } of plugins) add({ key: `plugin:${plugin.id}`, type: 'plugin', plugin, reload });
  for (const flag of flags) add({ key: flagNavKey(flag.key), type: 'flag', flag });

  // A group that was taken at once is no group any more, and an item answered on its own stays in the group it is in
  const others = decide.filter((item) => item !== lead);
  for (const row of foldRows(others, ({ key }) => !pendingOf(key)?.batch, standing)) {
    if (row.type === 'item') add(rowOf(row.item, pendingOf, said));
    else if (row.fold.items.some(({ key }) => !pendingOf(key)) || standing.has(row.fold.key)) add({ key: row.fold.key, type: 'group', fold: row.fold });
    else for (const item of row.fold.items) add(rowOf(item, pendingOf, said));
  }
  for (const item of failing) if (item !== lead) add(rowOf(item, pendingOf, said));
  return [...top, ...rest];
}

/**
 * The lines of decisions whose item no list holds any more: it ended elsewhere before the decision was through,
 * or the decision was refused for that. A stopped run has its line in Working.
 */
export function looseRows(rows: readonly DeskRow[], pending: readonly PendingAction[], failures: readonly FailedAction[]): DeskRow[] {
  const shown = new Set(rows.flatMap((row) => (row.type === 'group' ? [row.key, ...row.fold.items.map(({ key }) => key)] : [row.key])));
  return [
    ...pending.filter(({ key, action, batch }) => action !== 'stop' && !shown.has(key) && !batch?.members.some((member) => shown.has(member.key)))
      .map((entry): DeskRow => ({ key: entry.key, type: 'said', entry })),
    ...failures.filter(({ key, action }) => action !== 'stop' && !shown.has(key)).map((failure): DeskRow => ({ key: failure.key, type: 'failed', failure })),
  ];
}

/** Puts those lines where they stood among the rows, by the row that was before them. */
export function withLoose(rows: DeskRow[], loose: readonly DeskRow[], before: readonly string[]): DeskRow[] {
  if (loose.length === 0) return rows;
  const next = [...rows];
  for (const row of loose) {
    const at = before.indexOf(row.key);
    const previous = before.slice(0, Math.max(0, at)).reverse().find((key) => next.some((one) => one.key === key));
    const place = at < 0 ? next.length : previous === undefined ? 0 : next.findIndex(({ key }) => key === previous) + 1;
    next.splice(place, 0, row);
  }
  return next;
}

/** What a row was, for the line that stands in its place once it is gone. */
export function lastWords(row: DeskRow): { title: string; agentId?: string } {
  switch (row.type) {
    case 'question': return { title: row.item.title, agentId: row.item.ownerId };
    case 'item': return { title: row.item.title, agentId: row.item.ownerId };
    case 'group': return { title: row.fold.items.map(({ title }) => title).join(', '), agentId: row.fold.agentId };
    case 'said': return { title: row.entry.item.title, agentId: row.entry.item.ownerId };
    case 'failed': return { title: row.failure.item.title, agentId: row.failure.item.ownerId };
    case 'plugin': return { title: row.plugin.title, agentId: row.plugin.agentId };
    case 'flag': return { title: row.flag.note };
  }
}
