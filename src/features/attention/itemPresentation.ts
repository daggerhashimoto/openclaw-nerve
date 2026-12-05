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
  isNew: boolean;
}

/**
 * The deciding line a row shows under its title, whole: the agent's question, an update's
 * changes, else the first sentence of what the decision rests on.
 */
export function decidingLine(item: AttentionItem): string | undefined {
  const { ask, changes, evidence } = item.detail;
  if (item.kind === 'ask') return ask;
  if (changes && changes.length > 0) return changes.join(', ');
  return evidence ? firstSentence(evidence) : undefined;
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
