/**
 * Workboard client — typed wrappers over the OpenClaw Workboard plugin's gateway RPC.
 * @module
 *
 * Workboard is a bundled OpenClaw plugin that keeps agent-owned cards in one
 * store per Gateway. It is separate from Nerve's own Kanban board, so this
 * client is how Nerve reaches those cards: the dashboard's unified view lists,
 * moves, reassigns and comments on them through the Gateway instead of a second
 * local store. The plugin registers its methods only once it has loaded, so a
 * Gateway without it answers \`unknown method\`; every wrapper turns that (and a
 * method the connection already listed as absent) into one typed
 * {@link WorkboardUnsupportedError} a route reports as "not available on this
 * gateway".
 */

import { gatewayRpcCall, gatewayLacksMethod, GatewayMethodUnsupportedError } from './gateway-rpc.js';

/** The Gateway RPC methods this client speaks. */
export const WORKBOARD_METHODS = {
  listCards: 'workboard.cards.list',
  listBoards: 'workboard.boards.list',
  stats: 'workboard.cards.stats',
  createCard: 'workboard.cards.create',
  updateCard: 'workboard.cards.update',
  linkDependency: 'workboard.cards.linkDependency',
  moveCard: 'workboard.cards.move',
  commentCard: 'workboard.cards.comment',
  bulk: 'workboard.cards.bulk',
} as const;

export type WorkboardMethod = (typeof WORKBOARD_METHODS)[keyof typeof WORKBOARD_METHODS];

const DEFAULT_TIMEOUT_MS = 15_000;

/** The connected Gateway does not offer Workboard: its plugin is off or absent. */
export class WorkboardUnsupportedError extends Error {
  /** Read by \`unsupportedRequirement\` in \`gateway-support.ts\`. */
  readonly gatewayUnsupported: string;

  constructor(method: string) {
    super(`Workboard is not available on this gateway (${method}).`);
    this.name = 'WorkboardUnsupportedError';
    this.gatewayUnsupported = method;
  }
}

export type WorkboardCardStatus =
  | 'triage'
  | 'backlog'
  | 'todo'
  | 'scheduled'
  | 'ready'
  | 'running'
  | 'review'
  | 'blocked'
  | 'done';

export type WorkboardPriority = 'low' | 'normal' | 'high' | 'urgent';

/** One Workboard card. Unknown fields are preserved so a newer Gateway round-trips. */
export interface WorkboardCard {
  id: string;
  boardId?: string;
  title: string;
  notes?: string;
  status: WorkboardCardStatus;
  priority?: WorkboardPriority;
  agentId?: string | null;
  labels?: string[];
  createdAt?: number;
  updatedAt?: number;
  archivedAt?: number | null;
  [field: string]: unknown;
}

export interface WorkboardCardList {
  cards: WorkboardCard[];
  /** Per-board revision at read time, used to detect a change between pages. */
  revision?: unknown;
  /** Authoritative per-board total, when the Gateway reports one. */
  total?: number;
  /** Keyset cursor ({ position, createdAt, id }) for the next page; absent on the last page. */
  nextCursor?: unknown;
}

export interface WorkboardBoard {
  id: string;
  name?: string;
  kind?: string;
  [field: string]: unknown;
}

export interface ListCardsInput {
  boardId?: string;
  status?: string;
  agentId?: string;
  includeArchived?: boolean;
  limit?: number;
  after?: unknown;
}

export interface CreateCardInput {
  title: string;
  notes?: string;
  status?: WorkboardCardStatus;
  priority?: WorkboardPriority;
  agentId?: string;
  labels?: string[];
  boardId?: string;
  parents?: string[];
  [field: string]: unknown;
}

export interface UpdateCardPatch {
  parents?: string[];
  title?: string;
  notes?: string;
  status?: WorkboardCardStatus;
  priority?: WorkboardPriority;
  agentId?: string | null;
  labels?: string[];
  [field: string]: unknown;
}

function isUnknownMethod(err: unknown, method: string): boolean {
  if (err instanceof GatewayMethodUnsupportedError) return true;
  const message = err instanceof Error ? err.message : '';
  return message === `unknown method: ${method}`;
}

/** One RPC, with the two "the Gateway has no Workboard" answers folded into {@link WorkboardUnsupportedError}. */
async function callWorkboard(
  method: WorkboardMethod,
  params: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  if (gatewayLacksMethod(method)) throw new WorkboardUnsupportedError(method);
  try {
    return await gatewayRpcCall(method, params, timeoutMs);
  } catch (err) {
    if (isUnknownMethod(err, method)) throw new WorkboardUnsupportedError(method);
    throw err;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** Unwrap a card from either \`{ card }\` or a bare card object. */
function readCard(value: unknown): WorkboardCard | undefined {
  const record = asRecord(value);
  const card = record.card;
  if (card && typeof card === 'object') return card as WorkboardCard;
  if (typeof record.id === 'string') return record as WorkboardCard;
  return undefined;
}

/** List cards, optionally scoped to one board or status. */
export async function listWorkboardCards(input: ListCardsInput = {}): Promise<WorkboardCardList> {
  const params: Record<string, unknown> = {};
  if (input.boardId) params.boardId = input.boardId;
  if (input.status) params.status = input.status;
  if (input.agentId) params.agentId = input.agentId;
  if (input.includeArchived !== undefined) params.includeArchived = input.includeArchived;
  if (input.limit !== undefined) params.limit = input.limit;
  if (input.after !== undefined) params.after = input.after;

  const result = asRecord(await callWorkboard(WORKBOARD_METHODS.listCards, params));
  const cards = Array.isArray(result.cards) ? (result.cards as WorkboardCard[]) : [];
  return {
    cards,
    revision: result.revision,
    total: typeof result.total === 'number' ? result.total : undefined,
    nextCursor: result.nextCursor,
  };
}

/** List the boards a Gateway knows. */
export async function listWorkboardBoards(): Promise<WorkboardBoard[]> {
  const result = asRecord(await callWorkboard(WORKBOARD_METHODS.listBoards, {}));
  return Array.isArray(result.boards) ? (result.boards as WorkboardBoard[]) : [];
}

/** Read Workboard card statistics. */
export async function workboardStats(): Promise<Record<string, unknown>> {
  return asRecord(await callWorkboard(WORKBOARD_METHODS.stats, {}));
}

/** Create a card. */
export async function createWorkboardCard(input: CreateCardInput): Promise<WorkboardCard | undefined> {
  return readCard(await callWorkboard(WORKBOARD_METHODS.createCard, { ...input }));
}

/** Patch a card (title, notes, priority, labels, owner, and more). */
export async function updateWorkboardCard(id: string, patch: UpdateCardPatch): Promise<WorkboardCard | undefined> {
  const { parents, ...fields } = patch;
  if (parents?.length && gatewayLacksMethod(WORKBOARD_METHODS.linkDependency)) {
    throw new WorkboardUnsupportedError(WORKBOARD_METHODS.linkDependency);
  }
  let card: WorkboardCard | undefined;
  if (Object.keys(fields).length) {
    card = readCard(await callWorkboard(WORKBOARD_METHODS.updateCard, { id, patch: fields }));
  }
  for (const parentId of new Set(parents)) {
    card = readCard(await callWorkboard(WORKBOARD_METHODS.linkDependency, { parentId, childId: id }));
  }
  return card;
}

/** Reassign a card to another agent (or clear it with null). */
export async function reassignWorkboardCard(id: string, agentId: string | null): Promise<WorkboardCard | undefined> {
  return updateWorkboardCard(id, { agentId });
}

/** Move a card to a status, optionally on another board or at a position. */
export async function moveWorkboardCard(
  id: string,
  status: WorkboardCardStatus,
  options: { boardId?: string; position?: number } = {},
): Promise<WorkboardCard | undefined> {
  const params: Record<string, unknown> = { id, status };
  if (options.boardId) params.boardId = options.boardId;
  if (options.position !== undefined) params.position = options.position;
  return readCard(await callWorkboard(WORKBOARD_METHODS.moveCard, params));
}

/** Add a comment to a card. */
export async function commentWorkboardCard(id: string, body: string): Promise<unknown> {
  return callWorkboard(WORKBOARD_METHODS.commentCard, { id, body });
}
