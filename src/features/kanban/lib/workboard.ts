import { isGatewayRefusal } from '@/lib/gatewayRequestError';

export const WORKBOARD_STATUSES = ['triage', 'backlog', 'todo', 'scheduled', 'ready', 'running', 'review', 'blocked', 'done'] as const;
export type WorkboardStatus = typeof WORKBOARD_STATUSES[number];
/** In the order that asks for attention first. */
export const WORKBOARD_LANES: Record<WorkboardStatus, string> = {
  running: 'Running', blocked: 'Blocked', review: 'Review', ready: 'Ready', todo: 'To do',
  scheduled: 'Scheduled', triage: 'Triage', backlog: 'Backlog', done: 'Done',
};
export const NERVE_BOARD = Symbol('Nerve Tasks');
export type BoardSelection = string | null | typeof NERVE_BOARD;

export interface WorkboardBoard {
  id: string;
  name: string;
  /** Unarchived cards, including Done. */
  active: number;
}

/** Which of two cards waits for the other. Links that only relate cards, or lead to a web page, are not kept. */
export interface CardLink {
  type: 'parent' | 'child' | 'blocks' | 'blocked_by';
  targetCardId: string;
}

export interface WorkboardCard {
  id: string;
  boardId: string;
  title: string;
  status: WorkboardStatus;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  agentId?: string;
  labels: string[];
  notes?: string;
  links?: CardLink[];
  createdAt: number;
  updatedAt: number;
}

export const LIST_BOARDS = 'workboard.boards.list';
export const LIST_CARDS = 'workboard.cards.list';
export const MOVE_CARD = 'workboard.cards.move';
export const UPDATE_CARD = 'workboard.cards.update';
export type WorkboardRead = (method: string, params: Record<string, unknown>) => Promise<unknown>;
type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

interface Summary extends WorkboardBoard {
  total: number;
  updatedAt?: number;
}

export async function readBoards(rpc: WorkboardRead): Promise<Summary[]> {
  const result = await rpc(LIST_BOARDS, {});
  if (!record(result) || !Array.isArray(result.boards)) throw new Error('Invalid Workboard catalog');
  const boards: Summary[] = [];
  for (const board of result.boards) {
    // `archived` is a count of archived cards, not whether this board is archived.
    if (board.archivedAt || board.kind === 'sessions') continue;
    const { id, name, active, total, updatedAt } = board;
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(active) || !Number.isSafeInteger(total)) {
      throw new Error('Invalid Workboard summary');
    }
    boards.push({ id, name: name?.trim() || (id === 'default' ? 'Default board' : id), active, total, updatedAt });
  }
  return boards;
}

function linksOf(links: unknown): CardLink[] {
  if (!Array.isArray(links)) return [];
  return links.flatMap((link) => (record(link) && typeof link.targetCardId === 'string'
    && (link.type === 'parent' || link.type === 'child' || link.type === 'blocks' || link.type === 'blocked_by')
    ? [{ type: link.type, targetCardId: link.targetCardId }] : []));
}

/** Keep only fields the view uses. The wire rows also contain worker history and artifacts. */
function cardOf(row: Row, boardId: string): WorkboardCard | null {
  const metadata = record(row.metadata) ? row.metadata : undefined;
  if (metadata?.archivedAt) return null;
  const board = record(metadata?.automation) ? metadata.automation.boardId : undefined;
  if ((typeof board === 'string' && board.trim() || 'default') !== boardId) return null;
  const { id, title, status, priority, labels, notes, agentId, createdAt, updatedAt } = row;
  if (typeof id !== 'string' || typeof title !== 'string' || typeof createdAt !== 'number' || typeof updatedAt !== 'number'
    || !WORKBOARD_STATUSES.includes(status as WorkboardStatus)
    || (priority !== 'low' && priority !== 'normal' && priority !== 'high' && priority !== 'urgent')) {
    throw new Error('Invalid Workboard card');
  }
  const links = linksOf(metadata?.links);
  return {
    id, boardId, title, status: status as WorkboardStatus, priority, createdAt, updatedAt,
    labels: Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [],
    ...(typeof notes === 'string' && { notes }),
    ...(typeof agentId === 'string' && { agentId }),
    ...(links.length > 0 && { links }),
  };
}

/** One field at a time: the gateway moves a card by its own method, and patches the owner. */
export type CardChange = { status: WorkboardStatus } | { agentId: string | null };

/** What a change came to: the card as the gateway holds it now, if it is still on its board, and why it did not happen. */
export interface CardOutcome {
  card?: WorkboardCard;
  problem?: string;
  /** Nobody knows whether it happened, or the card left its board. Read the board again. */
  unsure?: boolean;
}

/** The time the card was last seen at goes along, so a change somebody else made in between is not written over. */
export async function changeCard(rpc: WorkboardRead, card: WorkboardCard, change: CardChange): Promise<CardOutcome> {
  const seen = { id: card.id, expectedUpdatedAt: card.updatedAt };
  try {
    const result = await ('status' in change ? rpc(MOVE_CARD, { ...seen, ...change }) : rpc(UPDATE_CARD, { ...seen, patch: change }));
    const row = record(result) ? result.card : undefined;
    const next = record(row) ? cardOf(row, card.boardId) : null;
    return next ? { card: next } : { unsure: true };
  } catch (error) {
    if (!isGatewayRefusal(error)) return { unsure: true, problem: 'The gateway did not answer.' };
    if (error.code !== 'workboard_conflict') return { problem: error.message };
    const row = record(error.details) ? error.details.card : undefined;
    const now = record(row) ? cardOf(row, card.boardId) : null;
    return { ...(now ? { card: now } : { unsure: true }), problem: 'The task changed in the meantime. Look at it again, then choose.' };
  }
}

export interface BoardSnapshot {
  board: Summary;
  cards: WorkboardCard[];
  revision?: Row;
}

/** The catalog's updatedAt includes the most recent card update. Counts also catch deletions. */
export function currentBoard(snapshot: BoardSnapshot | undefined, board: Summary): boolean {
  return !!snapshot && board.updatedAt !== undefined && board.updatedAt === snapshot.board.updatedAt
    && board.active === snapshot.board.active && board.total === snapshot.board.total;
}

/** Atlas pages 100 at a time. The plugin has no status, archive, limit or projection parameter. */
export async function readCards(
  rpc: WorkboardRead, board: Summary, previous: BoardSnapshot | undefined, signal: AbortSignal,
  onPage?: (read: number, cards: ReadonlyMap<string, WorkboardCard>, hasOpen: boolean) => void,
): Promise<BoardSnapshot> {
  if (!board.active) return { board, cards: [] };
  const cards = new Map<string, WorkboardCard>();
  const cursors = new Set<string>();
  let after: Row | undefined;
  let revision: Row | undefined;
  let read = 0;
  let hasOpen = false;
  do {
    signal.throwIfAborted();
    const query: Row = { boardId: board.id };
    if (after) query.after = after;
    else if (previous?.revision) query.sinceRevision = previous.revision;
    const page = await rpc(LIST_CARDS, query);
    signal.throwIfAborted();
    if (!record(page)) throw new Error('Invalid Workboard page');
    if (!after && page.unchanged === true && previous?.revision) return { ...previous, board };
    if (!Array.isArray(page.cards)) throw new Error('Missing Workboard cards');
    if (!after && record(page.revision)) revision = page.revision;
    for (const row of page.cards) {
      const card = cardOf(row, board.id);
      if (!card) continue;
      cards.set(card.id, card);
      if (card.status !== 'done') hasOpen = true;
    }
    const cursor = page.nextCursor;
    if (cursor == null) break;
    if (!record(cursor) || typeof cursor.id !== 'string' || !Number.isFinite(cursor.position)
      || !Number.isFinite(cursor.createdAt) || cursors.has(cursor.id) || !page.cards.length || cursors.size >= board.total) {
      throw new Error('Invalid Workboard cursor');
    }
    cursors.add(cursor.id);
    after = { id: cursor.id, position: cursor.position, createdAt: cursor.createdAt };
    read += page.cards.length;
    onPage?.(read, cards, hasOpen);
  } while (after);
  if (cards.size !== board.active) throw new Error('Workboard changed during pagination');
  return { board, cards: [...cards.values()], revision };
}
