/**
 * Small words for lists and counts: "Ada, Bo and 5 more", "Two to review, one to answer".
 *
 * Only for sentences. Counts in tables, tabs and the top bar stay digits, and dates, clocks and
 * durations have their own formatting.
 */

const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** A count in a sentence: a word up to twelve, digits from 13 on. */
export function numberWord(count: number): string {
  return NUMBER_WORDS[count] ?? String(count);
}

export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "one thing", "two things", "13 things". */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${numberWord(count)} ${count === 1 ? one : many}`;
}

/** How often something happened: "once", "twice", "3 times". */
export function timesWord(count: number): string {
  return count === 1 ? 'once' : count === 2 ? 'twice' : `${count} times`;
}

/** "Mon, Wed and Fri". */
export function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** What is left of a list that is not shown whole: "one more", "5 more". */
export function moreWords(more: number): string {
  return `${more === 1 ? 'one' : more} more`;
}

/** The first few names and how many are left: "Ada and 2 more", "mail, maps and 5 more". */
export function namesAndMore(names: readonly string[], shown = 1): string {
  const more = names.length - shown;
  return more > 0 ? `${names.slice(0, shown).join(', ')} and ${moreWords(more)}` : joinWords(names);
}

/** "Two to review, one to answer". What there is none of is left out, and nothing at all is an empty text. */
export function countsInWords(counts: ReadonlyArray<readonly [count: number, words: string]>): string {
  return capitalized(counts.filter(([count]) => count > 0).map(([count, words]) => `${numberWord(count)} ${words}`).join(', '));
}
