/**
 * The headlines of the Memory page. What the panels share when a list is loading, failed or empty is
 * not here.
 */

import { countOf } from '@/lib/text/lists';

/** "Ada noted two things today". */
export function notedToday(agent: string, lines: number): string {
  return `${agent} noted ${lines === 0 ? 'nothing' : countOf(lines, 'thing')} today`;
}

/** "9 lines mention launch", with the search as it was typed. In digits, since it changes while someone types. */
export function linesMention(lines: number, query: string): string {
  if (lines === 0) return 'No line matches';
  return `${lines} ${lines === 1 ? 'line mentions' : 'lines mention'} ${query.trim().replace(/\s+/g, ' ')}`;
}
