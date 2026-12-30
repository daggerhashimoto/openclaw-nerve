import type { WorkboardCard } from '../../../../server/lib/workboard-client';
import { dagEdges, type DagEdge } from './workboardDag';

/** A dependency read off card text, from the card that must finish first to the one that waits. */
export interface InferredDep extends DagEdge {
  reason: 'mention' | 'sequence' | 'title';
}

const STEP = /\b(?:step|phase|part|stage|pass|milestone|wave)\s*#?(\d{1,2})\b|\((\d{1,2})\s*\/\s*\d{1,2}\)|\b(\d{1,2})\s*\/\s*\d{1,2}\b|^\s*(\d{1,2})[.)]\s/i;
const AFTER = /\b(?:after|depends on|dependent on|blocked by|waits? (?:on|for)|once|requires|needs|following|builds on|follow-?up (?:to|of|on))\b/i;
const PHRASE = /\b(?:after|depends on|dependent on|blocked by|waits? (?:on|for)|once|requires|needs|following|builds on|follow up (?:to|of|on)|blocks|before|unblocks|prerequisite (?:for|of))\b/gi;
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

const notesOf = (card: WorkboardCard) => (typeof card.notes === 'string' ? card.notes : '');
const parentsOf = (card: WorkboardCard) => (Array.isArray(card.parents) ? card.parents.filter((id): id is string => typeof id === 'string') : []);

function norm(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}#/]+/gu, ' ').trim();
}

const afterMention = new RegExp(AFTER.source + '\\s*(?:card\\s+)?$', 'i');
const beforeMention = new RegExp(BEFORE.source + '\\s*(?:card\\s+)?$', 'i');

function direction(before: string) {
  if (afterMention.test(before)) return 'after';
  if (beforeMention.test(before)) return 'before';
}

/**
 * Dependencies implied by card text, in the spirit of planner task lists that set blockedBy
 * from the plan: an explicit id of another card, another card's title after a phrase like
 * "after" or "blocks", or numbered steps in one series ("Graph: step 2" waits on "Graph: step 1").
 * Existing links and anything that would close a loop are left out.
 */
export function inferDeps(cards: readonly WorkboardCard[]): InferredDep[] {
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
  // Titles indexed by their first three words, with a leading "the" dropped.
  const titled = new Map<string, { card: WorkboardCard; key: string }[]>();
  for (const c of cards) {
    const key = norm(c.title).replace(/^the\s+/, '');
    if (key.length < 12) continue;
    const head = key.split(' ', 3).join(' ');
    (titled.get(head) ?? titled.set(head, []).get(head)!).push({ card: c, key });
  }

  for (const card of cards) {
    const text = `${card.title}\n${notesOf(card).slice(0, 6000)}`;
    // Explicit card ids or id prefixes (8+ hex characters).
    for (const m of text.matchAll(/(?:^|[^\w-])#?([0-9a-f]{8}(?:-[0-9a-f]{4}){0,3}(?:-[0-9a-f]{12})?)\b/gi)) {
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
    const lower = norm(notesOf(card).slice(0, 6000));
    if (lower) {
      for (const m of lower.matchAll(PHRASE)) {
        const way = BEFORE.test(m[0]) && !AFTER.test(m[0]) ? 'before' : 'after';
        const rest = lower.slice((m.index ?? 0) + m[0].length).replace(/^\s*(?:the\s+)?/, '');
        const words = rest.split(' ', 3);
        const candidates = words.flatMap((_, i) => titled.get(words.slice(0, i + 1).join(' ')) ?? []);
        const matches = candidates.filter(({ key }) => rest === key || rest.startsWith(key + ' '))
          .sort((a, b) => b.key.length - a.key.length);
        const [other, runnerUp] = matches;
        if (!other || runnerUp?.key === other.key) continue;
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
    list.sort((a, b) => a.step - b.step || (a.card.createdAt ?? 0) - (b.card.createdAt ?? 0));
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

/**
 * Parent patches to write for cards still in triage: each triage card gains the inferred
 * upstream cards that are not done. Pairs written once before (and perhaps removed by a
 * person since) are skipped via `applied`.
 */
export function triagePatches(cards: readonly WorkboardCard[], deps: readonly InferredDep[], applied: ReadonlySet<string> = new Set()) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const patches = new Map<string, { card: WorkboardCard; parents: string[]; added: string[] }>();
  for (const dep of deps) {
    const card = byId.get(dep.to);
    const parent = byId.get(dep.from);
    if (!card || !parent || card.status !== 'triage' || parent.status === 'done') continue;
    if (applied.has(dep.from + '>' + dep.to)) continue;
    const patch = patches.get(card.id) ?? { card, parents: parentsOf(card), added: [] };
    if (patch.parents.includes(dep.from)) continue;
    patch.parents.push(dep.from);
    patch.added.push(dep.from);
    patches.set(card.id, patch);
  }
  return [...patches.values()];
}
