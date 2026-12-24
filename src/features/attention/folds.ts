/**
 * Folding same-kind requests on Waiting on you. Three or more waiting items from one agent of one
 * kind (reviews, proposals, exec approvals of the same command family) fold into one row,
 * "Forge has 6 tasks to review", whose main action takes them all at once ("Approve 6", "Allow
 * 3"). A fold never offers Reject, Deny or Stop as its main action, and what stands large
 * is never inside one (the caller folds only the rows under it). Pure.
 */

import type { ActionId } from './useAttentionActions';
import type { AttentionItem } from './types';

/** Fewest items that fold. */
export const FOLD_MIN = 3;
const NO_FOLDS: ReadonlySet<string> = new Set();

type FoldKind = 'review' | 'proposal' | 'approval';

export interface Fold {
  /** `fold:<agent>:<kind>[:<family>]`: stable while its items wait, and the group's undo key. */
  key: string;
  agentId: string;
  kind: FoldKind;
  /** An approval fold's command family ("git"). */
  family?: string;
  /** In board order. */
  items: AttentionItem[];
}

export type FoldedRow = { type: 'item'; item: AttentionItem } | { type: 'fold'; fold: Fold };

const FOLD_ACTION: Record<FoldKind, ActionId> = {
  review: 'approve',
  proposal: 'approve-proposal',
  approval: 'allow-once',
};

const SHELL_METACHAR_RE = /&&|\|\||[;|`\r\n]|\$\(/;
const UNSAFE_PROGRAMS = new Set(['sudo', 'sh', 'bash', 'zsh']);
const SUDO_TOKEN_RE = /(?:^|\/)sudo$/i;

function programName(word: string): string {
  const unquoted = word.replace(/^["']|["']$/g, '');
  return (unquoted.split('/').pop() ?? unquoted).toLowerCase();
}

/**
 * The program a command runs, as its family: env assignments and env are skipped and a path is
 * cut to its name ("FOO=1 /usr/bin/git push" is "git"). Returns empty for privileged (`sudo`),
 * chained/metacharacter, or shell-interpreter commands so they never batch-fold.
 */
export function commandFamily(command: string): string {
  const trimmed = command.trim();
  if (!trimmed || SHELL_METACHAR_RE.test(trimmed)) return '';
  const words = trimmed.split(/\s+/);
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index += 1;
      continue;
    }
    if (programName(word) === 'env') {
      index += 1;
      while (index < words.length && words[index].startsWith('-')) index += 1;
      continue;
    }
    break;
  }
  const program = words[index] ?? '';
  const name = programName(program);
  if (!name || UNSAFE_PROGRAMS.has(name)) return '';
  if (words.some((word) => SUDO_TOKEN_RE.test(word))) return '';
  return name;
}

function foldIdOf(item: AttentionItem): { agentId: string; kind: FoldKind; family?: string } | null {
  if (!item.ownerId) return null;
  switch (item.kind) {
    case 'review':
    case 'proposal':
      return { agentId: item.ownerId, kind: item.kind };
    case 'approval': {
      if (item.detail.warning?.trim()) return null;
      const decisions = item.detail.decisions ?? ['allow-once', 'deny'];
      if (!decisions.includes('allow-once')) return null;
      const family = commandFamily(item.detail.command ?? item.title);
      return family ? { agentId: item.ownerId, kind: 'approval', family } : null;
    }
    default:
      return null;
  }
}

/**
 * The rows in board order, with each group of three or more in its first item's place. Items
 * `canFold` turns down stay rows of their own. A fold in `standing` is open or under the pointer: it stays
 * a fold however few of its items are left, so that answering one of three does not take it apart.
 */
export function foldRows(
  items: readonly AttentionItem[],
  canFold: (item: AttentionItem) => boolean = () => true,
  standing: ReadonlySet<string> = NO_FOLDS,
): FoldedRow[] {
  const groups = new Map<string, Fold>();
  for (const item of items) {
    const id = canFold(item) ? foldIdOf(item) : null;
    if (!id) continue;
    const key = ['fold', id.agentId, id.kind, ...(id.family ? [id.family] : [])].join(':');
    const fold = groups.get(key) ?? { key, ...id, items: [] };
    fold.items.push(item);
    groups.set(key, fold);
  }
  const folded = new Map<string, Fold>();
  for (const fold of groups.values()) {
    if (fold.items.length >= FOLD_MIN || standing.has(fold.key)) for (const item of fold.items) folded.set(item.key, fold);
  }
  const rows: FoldedRow[] = [];
  const placed = new Set<string>();
  for (const item of items) {
    const fold = folded.get(item.key);
    if (!fold) {
      rows.push({ type: 'item', item });
    } else if (!placed.has(fold.key)) {
      placed.add(fold.key);
      rows.push({ type: 'fold', fold });
    }
  }
  return rows;
}

/** The fold's one action for all its items. */
export function foldAction(fold: Pick<Fold, 'kind'>): ActionId {
  return FOLD_ACTION[fold.kind];
}

/** "6 tasks to review", "3 proposals to decide on", "3 git commands to allow". */
export function foldKindWords(fold: Pick<Fold, 'kind' | 'family'>, count: number): string {
  switch (fold.kind) {
    case 'review':
      return `${count} ${count === 1 ? 'task' : 'tasks'} to review`;
    case 'proposal':
      return `${count} ${count === 1 ? 'proposal' : 'proposals'} to decide on`;
    case 'approval':
      return `${count} ${fold.family} ${count === 1 ? 'command' : 'commands'} to allow`;
  }
}

/** "Approve 6", "Allow 3". */
export function foldActionLabel(fold: Pick<Fold, 'kind'>, count: number): string {
  return `${fold.kind === 'approval' ? 'Allow' : 'Approve'} ${count}`;
}

/** The newest titles, newest first, for the fold's one muted line. */
export function foldTitles(fold: Pick<Fold, 'items'>): string {
  return [...fold.items]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
    .map((item) => item.title)
    .join(', ');
}
