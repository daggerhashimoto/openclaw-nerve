import type { Session } from '@/types';
import { isTopLevelAgentSessionKey } from './sessionKeys';
import { buildAgentSidebarTree, flattenAllTreeNodes } from './sessionTree';

/**
 * The main agent Cmd+Up (`-1`) or Cmd+Down (`1`) opens: the nearest agent row above or below the
 * open session in the Agents panel's order (pinned first, then main, then by name), wrapping at
 * either end. From a subagent, cron or chat room, Up opens the room's own agent, the row above it.
 * Null when no other agent is there to open.
 */
export function getAdjacentAgentSessionKey(
  sessions: Session[],
  currentSessionKey: string,
  direction: 1 | -1,
  pinnedKeys?: ReadonlySet<string>,
): string | null {
  const rows = flattenAllTreeNodes(buildAgentSidebarTree(sessions, { pinnedKeys })).map((node) => node.key);
  const agentRows = rows.flatMap((key, index) => (isTopLevelAgentSessionKey(key) ? [index] : []));
  if (agentRows.length === 0) return null;

  const at = rows.indexOf(currentSessionKey);
  let target: number;
  if (at === -1) {
    target = direction === 1 ? agentRows[0] : agentRows[agentRows.length - 1];
  } else if (direction === 1) {
    target = agentRows.find((index) => index > at) ?? agentRows[0];
  } else {
    const above = agentRows.filter((index) => index < at);
    target = above.length > 0 ? above[above.length - 1] : agentRows[agentRows.length - 1];
  }

  const key = rows[target];
  return key === currentSessionKey ? null : key;
}

/**
 * Whether Cmd+Up/Down switches agents for this key press. It does from anywhere that is not a text
 * field, and from the chat composer once the caret has nowhere to go that way: Up at the very start
 * of the draft, Down at its very end (an empty composer is both). Other fields, editors and open
 * dialogs keep the key for moving the caret.
 */
export function agentSwitchKeyApplies(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return true;
  const composer = target.closest('[data-chat-composer]');
  if (composer) {
    if (!(composer instanceof HTMLTextAreaElement)) return true;
    const { selectionStart, selectionEnd, value } = composer;
    return event.key === 'ArrowUp'
      ? selectionStart === 0 && selectionEnd === 0
      : selectionStart === value.length && selectionEnd === value.length;
  }
  if (target.closest('dialog, [role="dialog"], [role="alertdialog"]')) return false;
  return !(['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
}
