import type { WorkboardCard } from './workboard';
import { dagEdges, type DagEdge } from './workboardDag';

/** A dependency read off card text, from the card that must finish first to the one that waits. */
export interface InferredDep extends DagEdge {
  reason: 'mention' | 'sequence' | 'title';
}

const STEP = /\b(?:step|phase|part|stage|pass|milestone|wave)\s*#?(\d{1,2})\b|\((\d{1,2})\s*\/\s*\d{1,2}\)|\b(\d{1,2})\s*\/\s*\d{1,2}\b|^\s*(\d{1,2})[.)]\s/i;
const AFTER = /\b(?:after|depends on|dependent on|blocked by|waits? (?:on|for)|once|requires|needs|following|builds on|follow[- ]?up (?:to|of|on))\b/i;
const PHRASE = /\b(?:after|depends on|dependent on|blocked by|waits? (?:on|for)|once|requires|needs|following|builds on|follow ?up (?:to|of|on)|blocks|before|unblocks|prerequisite (?:for|of))\b/gi;
const BEFORE = /\b(?:blocks|before|unblocks|prerequisite (?:for|of))\b/i;

function stepOf(title: string): number | undefined {
  const m = STEP.exec(title);
  const value = m && (m[1] ?? m[2] ?? m[3] ?? m[4]);
  return value ? Number(value) : undefined;
}

/** "owner/repo#12: ..." or "[Nerve] ..." or "Graph view: ..." groups cards that belong together. */
export function seriesKey(title: string): string | undefined {
  const t = title.trim();
  const m = /^([\w.-]+\/[\w.-]+#\d+)\b/.exec(t) ?? /^\[([^\]]{2,40})\]/.exec(t) ?? /^([^:]{3,48}):\s/.exec(t);
  if (!m) return undefined;
  return m[1].replace(STEP, '').replace(/\s+/g, ' ').trim().toLowerCase() || undefined;
}


function norm(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}#/]+/gu, ' ').trim();
}

/** The nearest dependency phrase in the words just before a mention decides its direction. */
function direction(before: string): 'after' | 'before' | undefined {
  const a = [...before.matchAll(new RegExp(AFTER.source, 'gi'))].pop()?.index ?? -1;
  const b = [...before.matchAll(new RegExp(BEFORE.source, 'gi'))].pop()?.index ?? -1;
  if (a < 0 && b < 0) return undefined;
  return b > a ? 'before' : 'after';
}

/**
 * Dependencies implied by card text, in the spirit of planner task lists that set blockedBy
 * from the plan: an explicit id of another card, another card's title after a phrase like
 * "after" or "blocks", or numbered steps in one series ("Graph: step 2" waits on "Graph: step 1").
 * Existing links and anything that would close a loop are left out. Text on one board says
 * nothing about the cards of another, so each board is read by itself.
 *
 * These are only drawn, never written: on the gateway a parent takes a card out of Triage and
 * can make it ready to run, which nobody asks for by looking at a graph.
 */
export function inferDeps(cards: readonly WorkboardCard[]): InferredDep[] {
  const boards = new Map<string, WorkboardCard[]>();
  for (const card of cards) {
    const board = boards.get(card.boardId);
    if (board) board.push(card);
    else boards.set(card.boardId, [card]);
  }
  return [...boards.values()].flatMap(inferOnBoard);
}

function inferOnBoard(cards: readonly WorkboardCard[]): InferredDep[] {
  const out: InferredDep[] = [];
  const seen = new Set(dagEdges(cards).map((e) => e.from + '\n' + e.to));
  const add = (from: string, to: string, reason: InferredDep['reason']) => {
    if (from === to) return;
    const key = from + '\n' + to;
    if (seen.has(key) || seen.has(to + '\n' + from)) return;
    seen.add(key);
    out.push({ from, to, reason });
  };

  const byPrefix = (token: string) => {
    const hits = cards.filter((c) => c.id === token || (token.length >= 8 && c.id.startsWith(token)));
    return hits.length === 1 ? hits[0] : undefined;
  };
  // Titles indexed by their first three words, or all of a shorter one, with a leading "the" dropped.
  const titled = new Map<string, { card: WorkboardCard; key: string }[]>();
  for (const c of cards) {
    const key = norm(c.title).replace(/^the\s+/, '');
    if (key.length < 12) continue;
    const head = key.split(' ', 3).join(' ');
    (titled.get(head) ?? titled.set(head, []).get(head)!).push({ card: c, key });
  }

  for (const card of cards) {
    const text = `${card.title}\n${(card.notes ?? '').slice(0, 6000)}`;
    // Explicit card ids or id prefixes (8+ hex characters), read as far as they go: cut short,
    // one could fit two cards, or a card it does not name.
    for (const m of text.matchAll(/(?:^|[^\w-])#?([0-9a-f]{8}(?:-[0-9a-f]+)*)\b/gi)) {
      const target = byPrefix(m[1].toLowerCase());
      if (!target || target.id === card.id) continue;
      // A bare mention ("stalled card 1234abcd", "automation (5fad3675)") is not a
      // dependency; only an id right after a dependency phrase counts.
      const way = direction(text.slice(Math.max(0, (m.index ?? 0) - 24), m.index));
      if (way === 'before') add(card.id, target.id, 'mention');
      else if (way === 'after') add(target.id, card.id, 'mention');
    }
    // Another card's full title named right after a dependency phrase. Only the words
    // following a phrase are compared, so long notes stay cheap.
    const lower = norm((card.notes ?? '').slice(0, 6000));
    if (lower) {
      for (const m of lower.matchAll(PHRASE)) {
        const way = BEFORE.test(m[0]) && !AFTER.test(m[0]) ? 'before' : 'after';
        const rest = lower.slice((m.index ?? 0) + m[0].length).replace(/^\s*(?:the\s+)?/, '');
        const words = rest.split(' ', 3);
        const named = words
          .flatMap((_, i) => titled.get(words.slice(0, i + 1).join(' ')) ?? [])
          .filter(({ key }) => rest === key || rest.startsWith(key + ' '));
        // The longest title is the one meant. Two cards that share it, this one included,
        // leave open which.
        const longest = Math.max(...named.map(({ key }) => key.length));
        const [other, twin] = named.filter(({ key }) => key.length === longest);
        if (!other || twin || other.card.id === card.id) continue;
        if (way === 'before') add(card.id, other.card.id, 'title');
        else add(other.card.id, card.id, 'title');
      }
    }
  }

  // Numbered steps inside one series: each step waits on the nearest lower step.
  const series = new Map<string, { card: WorkboardCard; step: number }[]>();
  for (const card of cards) {
    const key = seriesKey(card.title);
    const step = stepOf(card.title);
    if (!key || step === undefined) continue;
    (series.get(key) ?? series.set(key, []).get(key)!).push({ card, step });
  }
  for (const list of series.values()) {
    list.sort((a, b) => a.step - b.step || a.card.createdAt - b.card.createdAt);
    for (let i = 1; i < list.length; i++) {
      const prev = list.slice(0, i).reverse().find((item) => item.step < list[i].step);
      if (prev) add(prev.card.id, list[i].card.id, 'sequence');
    }
  }
  return dropLoops(cards, out);
}

function dropLoops(cards: readonly WorkboardCard[], deps: InferredDep[]): InferredDep[] {
  const next = new Map<string, string[]>();
  const link = (a: string, b: string) => (next.get(a) ?? next.set(a, []).get(a)!).push(b);
  for (const e of dagEdges(cards)) link(e.from, e.to);
  const reaches = (from: string, to: string) => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const at = stack.pop()!;
      if (at === to) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      stack.push(...(next.get(at) ?? []));
    }
    return false;
  };
  const kept: InferredDep[] = [];
  for (const dep of deps) {
    if (reaches(dep.to, dep.from)) continue;
    link(dep.from, dep.to);
    kept.push(dep);
  }
  return kept;
}
