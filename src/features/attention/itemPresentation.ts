/** Shared words for Attention rows: the kind word, the pane each kind lights, and the per-item view data. */

import type { PaneState } from '@/lib/paneState';
import type { AttentionItem, AttentionKind } from './types';
import { firstSentence } from './today/buildDay';

export const KIND_WORD: Record<AttentionKind, string> = {
  approval: 'Approval',
  ask: 'Question',
  review: 'Review',
  proposal: 'Proposal',
  'task-failed': 'Run failed',
  'gone-quiet': 'Gone quiet',
  'cron-failed': 'Cron failed',
  'session-failed': 'Run failed',
  'task-running': 'Running',
  'session-running': 'Session running',
  'task-finished': 'Run finished',
  'cron-recovered': 'Cron recovered',
};

/** Decisions wait on the operator, failures are red, running is blue, finished history is dark. */
export function paneFor(kind: AttentionKind): { state: PaneState; label: string } {
  switch (kind) {
    case 'approval':
    case 'ask':
    case 'review':
    case 'proposal':
      return { state: 'operator', label: 'Waiting on you' };
    case 'task-failed':
    case 'cron-failed':
    case 'session-failed':
      return { state: 'error', label: 'Failed' };
    case 'gone-quiet':
      return { state: 'off', label: 'Gone quiet' };
    case 'task-running':
    case 'session-running':
      return { state: 'live', label: 'Running' };
    case 'task-finished':
    case 'cron-recovered':
      return { state: 'off', label: 'Finished' };
  }
}

/** "Open review", "Open proposal": the explicit way to the item's source. */
export function openLabel(item: AttentionItem): string {
  switch (item.open?.type) {
    case 'task':
      return item.kind === 'review' ? 'Open review' : 'Open task';
    case 'proposal':
      return 'Open proposal';
    case 'cron':
      return 'Open cron';
    case 'session':
      return 'Open in chat';
    default:
      return 'Open';
  }
}

/** Freshness is said only when it is not the default: a stale item reads "stale". */
export function freshnessNote(item: AttentionItem): string | null {
  return item.freshness === 'live' ? null : item.freshness;
}

/** Per-item display data the view computes once and hands to rows and the plate. */
export interface ItemView {
  reason: string;
  ownerName?: string;
  hue?: string;
  /** Whose note its evidence is, and from when; absent when the evidence is no note. */
  note?: string;
  isNew: boolean;
}

/** Markdown's inline marks, taken off: links and images keep their words, code and emphasis their text. */
function withoutMarks(line: string): string {
  return line
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/(`+)(.+?)\1/g, '$2')
    .replace(/(\*\*|~~)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .trim();
}

const FENCE = /^\s*(?:```|~~~)/;
const TABLE_OR_RULE = /^\s*(?:\||[-*_]{3,}\s*$)/;
const HEADING = /^\s*(?:#{1,6}\s+(\S.*)|\*\*([^*]+)\*\*:?\s*)$/;
const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

/** A sentence this short ("Done.", "All green.") says too little alone, so the next one comes along. */
const SHORT_LEAD = 12;

/**
 * The first sentence of a text written in Markdown, in plain words, for a line that cannot show
 * its marks. A heading gives way to what stands under it, and a block that ends on a colon or says
 * no more than "Done." takes the next one along. Code blocks and tables have no sentence.
 */
export function leadSentence(markdown: string): string {
  let heading = '';
  let lead = '';
  let fenced = false;
  let inBlock = false;
  for (const raw of markdown.split('\n')) {
    const fence = FENCE.test(raw);
    if (fence) fenced = !fenced;
    const title = fenced ? null : HEADING.exec(raw);
    if (title) heading ||= withoutMarks(title[1] ?? title[2]);
    if (fence || fenced || title || !raw.trim() || TABLE_OR_RULE.test(raw)) {
      inBlock = false;
      continue;
    }
    const sameBlock = inBlock && !LIST_MARK.test(raw);
    if (lead.length >= SHORT_LEAD && !sameBlock && !lead.endsWith(':')) break;
    lead = `${lead} ${withoutMarks(raw.replace(/^\s*>\s?/, '').replace(LIST_MARK, ''))}`.trim();
    inBlock = true;
  }
  const text = lead || heading || markdown.trim();
  const first = firstSentence(text);
  const rest = first.length < SHORT_LEAD ? text.slice(first.length).trim() : '';
  return rest ? `${first} ${firstSentence(rest)}` : first;
}

/**
 * The deciding line a row shows under its title, whole: the agent's question, an update's
 * changes, else the first sentence of what the decision rests on.
 */
export function decidingLine(item: AttentionItem): string | undefined {
  const { ask, changes, evidence } = item.detail;
  if (item.kind === 'ask') return ask;
  if (changes && changes.length > 0) return changes.join(', ');
  return evidence ? leadSentence(evidence) : undefined;
}

/**
 * The lead headline's size: large while it is a headline, stepping down as it grows into a
 * paragraph (an agent's question is shown whole, never cut), so a long one does not fill the screen.
 */
export function headlineSize(text: string): string {
  if (text.length <= 90) return 'text-[1.6rem] leading-[1.15]';
  if (text.length <= 180) return 'text-[1.333rem] leading-[1.22]';
  return 'text-[1.133rem] leading-[1.35]';
}
