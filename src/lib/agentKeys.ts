/**
 * The letters on agent keys, and the one place where an agent could get a color of its own.
 */

export interface KeyedAgent {
  id: string;
  name: string;
}

function charactersOf(name: string): string[] {
  return Array.from(name.trim()).filter((char) => /[\p{L}\p{N}]/u.test(char));
}

function firstLetterOf(name: string): string {
  const [first] = charactersOf(name);
  return first ? first.toUpperCase() : '?';
}

/**
 * The letters for every agent of a list: the first letter of the name, or two letters each when
 * two agents share it ("At" and "Ar"). The second letter is the next one of the name; when that
 * is shared too, it is the first later letter that tells the name apart from the others (Atlas and
 * Athena are "Al" and "Ah"). Names that cannot be told apart are numbered in the order given.
 *
 * Pass every agent the app knows, not only those on screen, so an agent keeps its letters from
 * one screen to the next.
 */
export function agentKeyLetters(agents: readonly KeyedAgent[]): Map<string, string> {
  const unique = [...new Map(agents.map((agent) => [agent.id, agent])).values()];
  const groups = new Map<string, KeyedAgent[]>();
  for (const agent of unique) {
    const first = firstLetterOf(agent.name);
    groups.set(first, [...(groups.get(first) ?? []), agent]);
  }

  const letters = new Map<string, string>();
  for (const [first, group] of groups) {
    if (group.length === 1) {
      letters.set(group[0].id, first);
      continue;
    }
    const taken = new Set<string>();
    for (const agent of group) {
      const own = charactersOf(agent.name).slice(1).map((char) => char.toLowerCase());
      const others = group
        .filter((other) => other.id !== agent.id)
        .map((other) => charactersOf(other.name).slice(1).map((char) => char.toLowerCase()));
      const apart = own.find((char, index) => !taken.has(char) && others.every((rest) => rest[index] !== char))
        ?? own.find((char) => !taken.has(char));
      let second = apart ?? '';
      for (let number = 1; second === ''; number += 1) {
        if (!taken.has(String(number))) second = String(number);
      }
      taken.add(second);
      letters.set(agent.id, `${first}${second}`);
    }
  }
  return letters;
}

/**
 * An agent's own color, for its key while it rests. Agents have none: a key shows who by its
 * letter, and what it does by its color. Should they get one again, return it here and every key
 * at rest takes it for its letter; the colors of work, waiting and failure stay in front.
 */
export function agentKeyColor(agentId: string | undefined): string | undefined {
  void agentId;
  return undefined;
}
