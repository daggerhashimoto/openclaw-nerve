import { useEffect, useMemo, useSyncExternalStore } from 'react';

/**
 * Identity hues for agent families. The lit colours keep their meaning (blue is
 * work in progress, cantaloupe is the operator or work waiting on them, red is
 * an error); an agent's hue shows in the glass of its pane while the light is
 * off, so idle rows and facade windows still say which family they belong to.
 * Subagents and cron children take lighter shades of their parent's hue.
 *
 * Cantaloupe is the operator's light and never an agent's, so it is not in the
 * palette (the main agent included), and neither blue is. Orchid sits in the widest
 * cool gap of the wheel, between Lilac and Rose, well away from both blues and from red.
 *
 * An agent's hue is a pure function of the fleet's roster: the agent ids the gateway lists
 * (`agents.list`), sorted, each taking the least-used hue in palette order. Every device sees
 * the same roster, so every device shows the same hues. Only the operator's explicit picks are
 * stored, and a pick always wins. Until the gateway has answered, the last roster this browser
 * saw stands in, and before any roster the ids the page has met so far, sorted.
 */
export const AGENT_HUES = [
  { hex: '#7CC99A', name: 'Mint' },
  { hex: '#B9A7FF', name: 'Lilac' },
  { hex: '#7FD1C7', name: 'Aqua' },
  { hex: '#FF7A9E', name: 'Rose' },
  { hex: '#E59BEA', name: 'Orchid' },
  { hex: '#6FC3F7', name: 'Sky' },
] as const;

/** The operator's cantaloupe, which older builds gave the main agent. A pick of it is dropped. */
const OPERATOR_HEX = '#ffa567';

export type AgentHueHex = (typeof AGENT_HUES)[number]['hex'];

/** The operator's explicit picks. The old `nerve:agent-colors` map mixed automatic picks in, so it is not read. */
export const PICKS_KEY = 'nerve:agent-hue-picks';
/** The last roster the gateway listed, so a reload paints the same hues before it answers again. */
export const ROSTER_KEY = 'nerve:agent-roster';

type Assignments = Readonly<Record<string, string>>;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function readJson(key: string): unknown {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) as unknown : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be full or disabled; the value still holds for this page.
  }
}

function readPicks(): Assignments {
  const parsed = readJson(PICKS_KEY);
  if (!parsed || typeof parsed !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [id, hex] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof hex === 'string' && HEX_RE.test(hex) && hex.toLowerCase() !== OPERATOR_HEX) out[id] = hex;
  }
  return out;
}

function readRoster(): string[] | null {
  const parsed = readJson(ROSTER_KEY);
  if (!Array.isArray(parsed)) return null;
  const ids = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? [...new Set(ids)].sort() : null;
}

interface Store {
  picks: Assignments;
  roster: string[] | null;
  /** Ids met on this page, the stand-in roster until the gateway lists one. */
  met: ReadonlySet<string>;
}

let store: Store = { picks: readPicks(), roster: readRoster(), met: new Set() };
const listeners = new Set<() => void>();

function commit(next: Store): void {
  store = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Store {
  return store;
}

/**
 * Pure planner. The roster is sorted and each id takes the least-used hue, first in palette
 * order, so up to six agents all differ and the same roster always gives the same hues. Ids
 * outside the roster follow it, sorted, so they never move a roster agent. Explicit picks are
 * laid over the plan last, so a pick never reshuffles the agents nobody picked for.
 */
export function planHues(roster: readonly string[], picks: Assignments = {}, extras: readonly string[] = []): Assignments {
  const listed = [...new Set(roster)].sort();
  const inRoster = new Set(listed);
  const order = [...listed, ...[...new Set(extras)].filter((id) => !inRoster.has(id)).sort()];
  const counts = AGENT_HUES.map(() => 0);
  const plan: Record<string, string> = {};
  for (const id of order) {
    const least = Math.min(...counts);
    const index = counts.indexOf(least);
    plan[id] = AGENT_HUES[index].hex;
    counts[index] += 1;
  }
  for (const [id, hex] of Object.entries(picks)) {
    if (HEX_RE.test(hex) && hex.toLowerCase() !== OPERATOR_HEX) plan[id] = hex;
  }
  return plan;
}

/** The gateway's roster (every id `agents.list` answered with). Remembered for the next load. */
export function setAgentRoster(ids: readonly string[]): void {
  const next = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].sort();
  if (next.length === 0) return;
  const current = store.roster;
  if (current && current.length === next.length && current.every((id, index) => id === next[index])) return;
  writeJson(ROSTER_KEY, next);
  commit({ ...store, roster: next });
}

/** Operator override: remember a hue for one agent. It wins over the roster's plan. */
export function setAgentHue(agentId: string, hex: string): void {
  if (store.picks[agentId] === hex || hex.toLowerCase() === OPERATOR_HEX || !HEX_RE.test(hex)) return;
  const picks = { ...store.picks, [agentId]: hex };
  writeJson(PICKS_KEY, picks);
  commit({ ...store, picks });
}

/** Lighter shade of a family hue for children: depth 1 and deeper step toward white. */
export function shadeFor(hex: string, depth: number): string {
  if (depth <= 0) return hex;
  const keep = depth === 1 ? 62 : 44;
  return `color-mix(in srgb, ${hex} ${keep}%, white)`;
}

/** Test hook: forget every pick, the roster and the ids met. */
export function resetAgentHues(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(PICKS_KEY);
      localStorage.removeItem(ROSTER_KEY);
    } catch {
      // Nothing stored to clear.
    }
  }
  commit({ picks: {}, roster: null, met: new Set() });
}

function planFor(snapshot: Store, ids: readonly string[]): Assignments {
  if (snapshot.roster) return planHues(snapshot.roster, snapshot.picks, ids);
  return planHues([...snapshot.met, ...ids], snapshot.picks);
}

/**
 * Hues for agent families. `agentIds` are the ids this view shows; they matter only before the
 * gateway has listed a roster (they join the stand-in) and for ids it does not list.
 */
export function useAgentHues(agentIds: readonly string[]): { hueFor: (agentId: string) => string; assignments: Assignments } {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const plan = useMemo(() => planFor(snapshot, agentIds), [snapshot, agentIds]);

  // Ids this view met join the stand-in roster, so every view plans from the same set.
  useEffect(() => {
    const fresh = agentIds.filter((id) => !store.met.has(id));
    if (fresh.length > 0) commit({ ...store, met: new Set([...store.met, ...fresh]) });
  }, [agentIds]);

  const hueFor = useMemo(
    () => (agentId: string) => plan[agentId] ?? planFor(snapshot, [...agentIds, agentId])[agentId],
    [plan, snapshot, agentIds],
  );

  return { hueFor, assignments: plan };
}

/**
 * Style for a name set in its family hue. The colour goes through a custom property so the
 * stylesheet can darken it on the paper themes, where a raw identity hue would fail contrast.
 */
export function nameHueStyle(hue?: string): React.CSSProperties | undefined {
  return hue ? ({ '--name-hue': hue } as React.CSSProperties) : undefined;
}
