/**
 * The transcript as turns: what was asked, the work behind each answer, the answers.
 *
 * A turn begins with a prompt and ends before the next one. What came by itself (a report of another
 * agent, a cron's result) begins a turn that nobody asked for. Pure: rows go in, turns come out, and a
 * turn whose rows did not change comes out as the same object, so that only the turn at work is drawn
 * again while an answer arrives.
 */

import { isBlankAssistantRow, type ChatMsg } from '../types';
import { dayKey } from '../utils';
import { askOf, isWorkRow, messageKey, reportsFailure, rowKey } from './rows';

export type TurnPart =
  /** Tool calls, thinking, narration and messages put into the reply, in order. */
  | { kind: 'work'; key: string; rows: ChatMsg[]; elapsed: number | null }
  /** `elapsed` only where no work stands before it to say it. */
  | { kind: 'answer'; key: string; row: ChatMsg; elapsed: number | null }
  /** One line at 13: a notice, a system or event row, a question nobody answered. */
  | { kind: 'line'; key: string; row: ChatMsg };

/** What a turn begins with. `delivered` came by itself, `notice` is a line that set the agent to work. */
export type TurnHead = 'prompt' | 'cron' | 'agent' | 'answered' | 'delivered' | 'notice' | 'none';

export interface Turn {
  key: string;
  head: TurnHead;
  /** The row that heads the turn, when somebody asked. */
  ask: ChatMsg | null;
  at: Date;
  day: string;
  parts: TurnPart[];
  /** Every row of the turn, from top to bottom. */
  rows: ChatMsg[];
}

export interface TurnOptions {
  /** Keys of the messages the operator put into a reply in progress (Steer). */
  steered?: ReadonlySet<string>;
  /** The turns as they were, so that unchanged ones stay the same objects. */
  previous?: readonly Turn[];
}

type RowKind = 'prompt' | 'agent' | 'answered' | 'delivered' | 'notice' | 'line' | 'work' | 'answer';

function kindOf(row: ChatMsg): RowKind {
  if (row.questionSummary) return row.questionSummary.status === 'answered' ? 'answered' : 'line';
  if (row.agentMessage?.direction === 'received') return 'agent';
  if (row.stopped) return 'work';
  if (row.isSystemNotification) return row.role === 'user' ? 'notice' : 'line';
  if (row.role === 'user') return 'prompt';
  if (isWorkRow(row)) return 'work';
  if (row.role !== 'assistant') return 'line';
  return row.delivered ? 'delivered' : 'answer';
}

/** The key a prompt was sent under, as both its local row and its recorded one carry it. */
export function sentKeyOf(row: ChatMsg): string | undefined {
  return row.tempId ?? row.idempotencyKey?.replace(/:user$/, '');
}

/** Work is known by its place in the turn, so that a run on screen keeps its place when its first row comes in. */
export function workKey(before: readonly TurnPart[]): string {
  return `work-${before.filter((part) => part.kind === 'work').length}`;
}

const lastPart = (turn: Turn): TurnPart | undefined => turn.parts[turn.parts.length - 1];

/** Whether the turn has its answer, and nothing went on after it. */
export function isAnswered(turn: Turn): boolean {
  for (let i = turn.parts.length - 1; i >= 0; i -= 1) {
    if (turn.parts[i].kind !== 'line') return turn.parts[i].kind === 'answer';
  }
  return false;
}

/** Whether nothing more is to come for what was asked: answered, stopped, or ended in an error. */
function isSettled(turn: Turn): boolean {
  return isAnswered(turn) || turn.rows.some((row) => row.stopped || (row.role === 'system' && reportsFailure(row)));
}

/** Whether the run that wrote the turn's last answer is known to be over. */
function isOver(turn: Turn): boolean {
  const last = [...turn.parts].reverse().find((part) => part.kind !== 'line');
  return last?.kind === 'answer' && Boolean(last.row.terminalRunId || last.row.liveFinal);
}

/** Milliseconds from the prompt to the answer; null when the clock cannot say. */
function elapsedBetween(from: Date | undefined, to: Date): number | null {
  const ms = from ? to.getTime() - from.getTime() : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

class Builder {
  readonly turns: Turn[] = [];
  /** When the open question of each turn was put; it is answered once. */
  private readonly asked = new Map<Turn, Date>();
  private readonly keys = new Set<string>();

  get current(): Turn | undefined { return this.turns[this.turns.length - 1]; }

  begin(head: TurnHead, first: ChatMsg, ask: ChatMsg | null = null): Turn {
    const base = ask ? messageKey(ask) : `from-${rowKey(first)}`;
    let key = base;
    for (let again = 2; this.keys.has(key); again += 1) key = `${base}~${again}`;
    this.keys.add(key);
    const turn: Turn = { key, head, ask, at: first.timestamp, day: dayKey(first.timestamp), parts: [], rows: ask ? [ask] : [] };
    this.turns.push(turn);
    if (ask || head === 'notice') this.asked.set(turn, first.timestamp);
    return turn;
  }

  work(turn: Turn, row: ChatMsg) {
    turn.rows.push(row);
    const last = lastPart(turn);
    if (last?.kind === 'work') last.rows.push(row);
    else turn.parts.push({ kind: 'work', key: workKey(turn.parts), rows: [row], elapsed: null });
  }

  answer(turn: Turn, row: ChatMsg) {
    turn.rows.push(row);
    const elapsed = elapsedBetween(this.asked.get(turn), row.timestamp);
    this.asked.delete(turn);
    const last = lastPart(turn);
    if (last?.kind === 'work') last.elapsed = elapsed;
    turn.parts.push({ kind: 'answer', key: rowKey(row), row, elapsed: last?.kind === 'work' ? null : elapsed });
  }

  line(turn: Turn, row: ChatMsg) {
    turn.rows.push(row);
    turn.parts.push({ kind: 'line', key: rowKey(row), row });
  }

  /**
   * Where a row that nobody asked for goes. A prompt sent while a reply was on screen waits for that
   * reply, so what comes next still belongs to the turn before it. Work on a later day, after the turn
   * had its answer, begins a turn of its own: it was not what that prompt asked for.
   */
  placeFor(row: ChatMsg): Turn {
    const { current } = this;
    if (!current) return this.begin('none', row);
    let turn = current;
    for (let i = this.turns.length - 1; i > 0 && this.turns[i].ask?.midRun && this.turns[i].parts.length === 0; i -= 1) {
      if (isSettled(this.turns[i - 1])) break;
      turn = this.turns[i - 1];
    }
    if (turn === current && isAnswered(turn) && dayKey(row.timestamp) !== turn.day) return this.begin('none', row);
    return turn;
  }

  /** A stop belongs to the run that was under way, also when a message that waited for it has gone in since. */
  placeForStop(row: ChatMsg): Turn {
    let at = this.turns.length - 1;
    while (at > 0 && this.turns[at].ask && this.turns[at].parts.length === 0 && !isSettled(this.turns[at - 1])) at -= 1;
    return this.turns[at] ?? this.placeFor(row);
  }
}

function sameTurn(a: Turn, b: Turn): boolean {
  return a.head === b.head && a.day === b.day && a.rows.length === b.rows.length && a.rows.every((row, i) => row === b.rows[i])
    && a.parts.length === b.parts.length && a.parts.every((part, i) => part.kind === b.parts[i].kind);
}

export function buildTurns(rows: readonly ChatMsg[], { steered, previous }: TurnOptions = {}): Turn[] {
  const build = new Builder();
  // Event lines that came with a prompt stand before it in the rows, and under it on the page.
  let held: ChatMsg[] = [];
  const letGo = (turn?: Turn) => {
    for (const row of held) build.line(turn ?? build.placeFor(row), row);
    held = [];
  };

  for (const row of rows) {
    if (isBlankAssistantRow(row)) continue;
    const kind = kindOf(row);
    if (kind === 'line' && row.role === 'event') {
      held.push(row);
      continue;
    }
    const withPrompt = kind === 'prompt' && held.length > 0 && held[held.length - 1].timestamp.getTime() === row.timestamp.getTime();
    if (!withPrompt) letGo();

    switch (kind) {
      case 'prompt': {
        const sent = sentKeyOf(row);
        const running = build.current;
        if (sent && steered?.has(sent) && running && !isOver(running)) build.work(running, row);
        else build.begin(askOf(row).cron ? 'cron' : 'prompt', row, row);
        letGo(build.current);
        break;
      }
      case 'agent':
        build.begin('agent', row, row);
        break;
      case 'answered':
        build.begin('answered', row, row);
        break;
      case 'delivered': {
        // A post the agent made on the way is an answer of the run it came in.
        const turn = row.delivery?.from === 'post' && build.current && !isOver(build.current) ? build.placeFor(row) : build.begin('delivered', row);
        build.answer(turn, row);
        break;
      }
      case 'notice': {
        // Several that came before the agent did anything stand together.
        const open = build.current?.head === 'notice' && build.current.parts.every((part) => part.kind === 'line');
        build.line(open && build.current ? build.current : build.begin('notice', row), row);
        break;
      }
      case 'line':
        build.line(build.placeFor(row), row);
        break;
      case 'work':
        build.work(row.stopped ? build.placeForStop(row) : build.placeFor(row), row);
        break;
      default:
        build.answer(build.placeFor(row), row);
    }
  }
  letGo();

  if (!previous?.length) return build.turns;
  const before = new Map(previous.map((turn) => [turn.key, turn]));
  const turns = build.turns.map((turn) => {
    const old = before.get(turn.key);
    return old && sameTurn(old, turn) ? old : turn;
  });
  return turns.length === previous.length && turns.every((turn, i) => turn === previous[i]) ? previous as Turn[] : turns;
}

/**
 * The turn a run on screen writes to: the last one, unless that is only a message sent meanwhile,
 * which waits for the reply before it.
 */
export function runningTurn(turns: readonly Turn[]): Turn | undefined {
  let at = turns.length - 1;
  while (at > 0 && turns[at].ask?.midRun && turns[at].parts.length === 0 && !isSettled(turns[at - 1])) at -= 1;
  return turns[at];
}

/**
 * A turn for a run that no turn on the page belongs to: the chat is empty, or the run began by itself
 * after the last answer. Its prompt, if it has one, comes with history and takes over.
 */
export function unheadedTurn(turns: readonly Turn[], startedAt: number): Turn | null {
  const last = runningTurn(turns);
  const lastRow = last?.rows.at(-1);
  if (last && !(isAnswered(last) && lastRow && lastRow.timestamp.getTime() < startedAt)) return null;
  const at = new Date(startedAt);
  return { key: 'run', head: 'none', ask: null, at, day: dayKey(at), parts: [], rows: [] };
}

/** The answer of a turn as Markdown, without the steps. A turn that has none gives what was asked. */
export function turnAsMarkdown(turn: Turn): string {
  const answers = turn.parts.flatMap((part) => (part.kind === 'answer' && part.row.rawText.trim() ? [part.row.rawText.trim()] : []));
  if (answers.length > 0) return answers.join('\n\n');
  return turn.ask && !turn.ask.questionSummary ? askOf(turn.ask).text : turn.rows.map((row) => row.rawText.trim()).filter(Boolean).join('\n\n');
}

/** The one line a turn is told by, on the ruler: what was asked, or the start of what came by itself. */
export function turnTitle(turn: Turn): string {
  const words = turn.ask ? titleOfAsk(turn.ask) : turn.rows[0]?.systemLabel || turn.rows.find((row) => row.rawText.trim())?.rawText || '';
  return words.replace(/\s+/g, ' ').trim();
}

function titleOfAsk(row: ChatMsg): string {
  if (row.questionSummary) return row.questionSummary.questions.map((question) => question.question).join(' ');
  if (row.agentMessage?.summary) return row.agentMessage.summary;
  const { text } = askOf(row);
  return text.trim() || row.uploadAttachments?.map((file) => file.name).join(', ') || (row.images?.length || row.extractedImages?.length ? 'Picture' : '');
}
