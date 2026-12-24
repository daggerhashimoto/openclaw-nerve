import { memo, useCallback, useEffect, useId, useRef, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, EllipsisVertical, ListX, MailCheck, PenLine, Pin, PinOff, SlidersHorizontal, Square, Trash2, type LucideIcon } from 'lucide-react';
import type { GranularAgentState } from '@/types';
import type { TreeNode } from './sessionTree';
import { AgentKey } from '@/components/ui/AgentKey';
import { Lamp } from '@/components/ui/Lamp';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu';
import { useChanges, usePanel } from '@/features/workspace/panel/panelContext';
import { paneActivity, paneActivityLabel } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import { RowClock } from './RowClock';
import type { RowNote } from './rowNote';
import { RunRetryText } from './RunRetryText';
import { SessionInfoPanel } from './SessionInfoPanel';
import { getStatusMeta } from './statusUtils';

/** How long the pointer rests on a row before its room starts loading; passing over rows loads nothing. */
const PREFETCH_HOVER_MS = 80;
/** Chats below chats move in by one step per level, up to this many. */
const DEEPEST = 5;

const TONES = { error: 'text-red-text', operator: 'text-operator-text', live: 'text-live-text' } as const;

interface SessionNodeProps {
  node: TreeNode;
  isActive: boolean;
  /** What the row says at its right end; null while it rests. */
  note: RowNote | null;
  /** The note stands for chats folded into this row, so the row's own lamp stays dark. */
  noteIsFolded?: boolean;
  running: boolean;
  label: string;
  /** An agent: its key, and its model in few words. */
  agent?: { id: string; letters: string; model: string };
  isExpanded: boolean;
  /** Chats right below this one; 0 when it cannot fold. */
  childCount: number;
  isUnread: boolean;
  isPinned?: boolean;
  isRenaming: boolean;
  renameValue: string;
  /** Why the gateway refused the last rename of this row; set only on the row being renamed. */
  renameError?: string | null;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  /** The step it is at. A cron has none. */
  granularStatus?: GranularAgentState;
  /** The start of a reply nobody has read. */
  preview?: string;
  /** Tokens with what it has written in this run. */
  activityTokens: number;
  onSelect: (key: string) => void;
  /** The row is about to be chosen: its room can start loading. */
  onPrefetch?: (key: string) => void;
  onToggleExpand: (key: string) => void;
  onMarkRead?: (key: string) => void;
  onDelete?: (key: string, label: string) => void;
  /** What the delete button says; an agent is removed. */
  deleteLabel?: string;
  onStartRename?: (key: string, label: string) => void;
  onTogglePin?: (key: string) => void;
  /** Opens the agent's models and efforts. */
  onOpenModels?: (agentId: string) => void;
  /** Only on an agent that has old subagents: the window that deletes them together. */
  onClearSubagents?: (agentId: string) => void;
  onAbort?: (key: string) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameBlur: () => void;
  onRenameCancel: () => void;
  /** The actions are in a menu: on touch screens and in the compact layout. */
  menu?: boolean;
}

function sameNote(a: RowNote | null, b: RowNote | null): boolean {
  return a === b || (a !== null && b !== null && a.kind === b.kind && a.words === b.words && a.since === b.since);
}

function arePropsEqual(prev: SessionNodeProps, next: SessionNodeProps): boolean {
  return (
    prev.node.key === next.node.key &&
    prev.node.session === next.node.session &&
    prev.node.depth === next.node.depth &&
    prev.isActive === next.isActive &&
    sameNote(prev.note, next.note) &&
    prev.noteIsFolded === next.noteIsFolded &&
    prev.running === next.running &&
    prev.label === next.label &&
    prev.agent?.id === next.agent?.id &&
    prev.agent?.letters === next.agent?.letters &&
    prev.agent?.model === next.agent?.model &&
    prev.isExpanded === next.isExpanded &&
    prev.childCount === next.childCount &&
    prev.isUnread === next.isUnread &&
    prev.isPinned === next.isPinned &&
    prev.isRenaming === next.isRenaming &&
    // What is typed matters to the row that is renamed, not to the others
    (!next.isRenaming || (prev.renameValue === next.renameValue && prev.renameError === next.renameError)) &&
    prev.granularStatus === next.granularStatus &&
    prev.preview === next.preview &&
    prev.activityTokens === next.activityTokens &&
    prev.deleteLabel === next.deleteLabel &&
    prev.menu === next.menu &&
    prev.onToggleExpand === next.onToggleExpand &&
    prev.onMarkRead === next.onMarkRead &&
    // Rename, Pin, Delete, and Stop are offered by handler presence, so a handler coming or going must re-render
    Boolean(prev.onStartRename) === Boolean(next.onStartRename) &&
    Boolean(prev.onTogglePin) === Boolean(next.onTogglePin) &&
    Boolean(prev.onOpenModels) === Boolean(next.onOpenModels) &&
    Boolean(prev.onClearSubagents) === Boolean(next.onClearSubagents) &&
    Boolean(prev.onDelete) === Boolean(next.onDelete) &&
    Boolean(prev.onAbort) === Boolean(next.onAbort) &&
    // The renamed row commits what is typed now
    (!next.isRenaming || (prev.onRenameCommit === next.onRenameCommit && prev.onRenameBlur === next.onRenameBlur))
  );
}

interface RowAction {
  /** What the button is, whatever it says now: Pin stays the same button as Unpin and keeps the focus. */
  id: string;
  icon: LucideIcon;
  label: string;
  run: () => void;
  /** It would change something at the gateway, so it waits for a connection. */
  changes?: boolean;
  tone?: 'failed';
}

/** One row of the agents list: an agent with its key, or a chat with its lamp, and the one thing it has to say. */
export const SessionNode = memo(function SessionNode({
  node, isActive, note, noteIsFolded = false, running, label, agent, isExpanded, childCount, isUnread, isPinned = false,
  isRenaming, renameValue, renameError, renameInputRef, granularStatus, preview, activityTokens,
  onSelect, onPrefetch, onToggleExpand, onMarkRead, onDelete, deleteLabel = 'Delete', onStartRename, onTogglePin, onOpenModels, onClearSubagents, onAbort,
  onRenameChange, onRenameCommit, onRenameBlur, onRenameCancel, menu = false,
}: SessionNodeProps) {
  const { session, key: sessionKey, depth } = node;
  const renameErrorId = useId();
  const changes = useChanges();
  const { lost } = usePanel();

  // Start loading the room while the pointer or focus rests on its row, or at once when the row is pressed
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPrefetch = useCallback(() => {
    if (prefetchTimerRef.current === null) return;
    clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = null;
  }, []);
  const prefetchNow = useCallback(() => {
    cancelPrefetch();
    onPrefetch?.(sessionKey);
  }, [cancelPrefetch, onPrefetch, sessionKey]);
  const prefetchSoon = useCallback(() => {
    if (!onPrefetch || prefetchTimerRef.current !== null) return;
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null;
      onPrefetch(sessionKey);
    }, PREFETCH_HOVER_MS);
  }, [onPrefetch, sessionKey]);
  useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const actions: RowAction[] = [];
  if (onAbort && running) actions.push({ id: 'stop', icon: Square, label: 'Stop', run: () => onAbort(sessionKey), changes: true, tone: 'failed' });
  // Reading and pinning are kept in this browser, so they need no connection
  if (isUnread && onMarkRead) actions.push({ id: 'read', icon: MailCheck, label: 'Mark as read', run: () => onMarkRead(sessionKey) });
  if (agent && onOpenModels) actions.push({ id: 'models', icon: SlidersHorizontal, label: 'Model and effort', run: () => onOpenModels(agent.id) });
  if (agent && onClearSubagents) actions.push({ id: 'clear', icon: ListX, label: 'Delete old subagents', run: () => onClearSubagents(agent.id), changes: true });
  if (onTogglePin) actions.push({ id: 'pin', icon: isPinned ? PinOff : Pin, label: isPinned ? 'Unpin' : 'Pin', run: () => onTogglePin(sessionKey) });
  // sessions.patch accepts a label on any session the gateway lists, so every row can be renamed.
  if (onStartRename && !isRenaming) actions.push({ id: 'rename', icon: PenLine, label: 'Rename', run: () => onStartRename(sessionKey, label), changes: true });
  // SessionList withholds onDelete for sessions the gateway refuses to delete (sessionDeletion.ts).
  if (onDelete) actions.push({ id: 'delete', icon: Trash2, label: deleteLabel, run: () => onDelete(sessionKey, label), changes: true, tone: 'failed' });

  const retry = running ? granularStatus?.retry : undefined;
  // What the work is right now: thinking, writing, or the tool and what it does. The row's clock leaves it to the card.
  const step = running && granularStatus ? getStatusMeta(granularStatus) : null;
  const doing = running && granularStatus
    ? step?.name ? [step.name, step.text].filter(Boolean).join(' · ') : retry?.message ?? paneActivityLabel(paneActivity(granularStatus))
    : undefined;
  const ownState = noteIsFolded ? 'off' : note?.lamp ?? 'off';
  const lampLabel = ownState === 'live' ? retry?.message ?? paneActivityLabel(granularStatus ? paneActivity(granularStatus) : null, granularStatus?.toolName) : undefined;

  let said: ReactNode = null;
  if (retry && note?.kind === 'works') said = <RunRetryText retry={retry} short className="type-small row-note truncate text-live-text" />;
  else if (note) {
    said = note.since === undefined
      ? <span className={cn('type-small row-note', TONES[note.lamp])}>{note.words}</span>
      : <span className="type-mono row-note text-live-text"><RowClock since={note.since} until={lost.since} /></span>;
  } else if (agent?.model) said = <span className="type-small row-note row-model">{agent.model}</span>;

  const level = Math.min(depth, DEEPEST) - 1;
  const inset = { '--row-level': Math.max(0, level) } as CSSProperties;
  const mark = agent
    ? <AgentKey name={label} letters={agent.letters} agentId={agent.id} state={ownState} decorative />
    : <Lamp state={ownState} label={lampLabel} />;
  const showRenameError = isRenaming && Boolean(renameError);

  return (
    <>
      <div className="agents-row group" data-kind={agent ? 'agent' : 'chat'} data-open={isActive ? '' : undefined} style={inset}>
        {/* Beside the row's button, never inside it: two controls */}
        {childCount > 0 && (
          <button
            type="button"
            className="row-fold reach"
            aria-expanded={isExpanded}
            aria-label={isExpanded ? 'Collapse' : 'Expand'}
            title={isExpanded ? undefined : `${childCount} ${childCount === 1 ? 'chat' : 'chats'} inside`}
            onClick={(event: MouseEvent) => {
              event.stopPropagation();
              onToggleExpand(sessionKey);
            }}
          >
            {isExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          </button>
        )}

        {isRenaming ? (
          <div className="row-main">
            {mark}
            <input
              ref={renameInputRef}
              type="text"
              aria-label={`New name for ${label}`}
              value={renameValue}
              onChange={(e) => onRenameChange(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') onRenameCommit();
                if (e.key === 'Escape') {
                  e.preventDefault();
                  onRenameCancel();
                }
              }}
              onBlur={onRenameBlur}
              onClick={(e) => e.stopPropagation()}
              aria-invalid={showRenameError || undefined}
              aria-describedby={showRenameError ? renameErrorId : undefined}
              className="field row-rename"
            />
          </div>
        ) : (
          <SessionInfoPanel session={session} running={running} preview={preview} doing={doing} tokens={activityTokens} className="row-face">
            <button
              type="button"
              className="row-main focus-inside"
              data-row={sessionKey}
              aria-current={isActive ? 'true' : undefined}
              onClick={() => onSelect(sessionKey)}
              onPointerEnter={prefetchSoon}
              onPointerLeave={cancelPrefetch}
              onPointerDown={prefetchNow}
              onFocus={prefetchSoon}
              onBlur={cancelPrefetch}
            >
              {mark}
              <span className="row-title">
                <span className={cn('truncate', agent && 'type-card')}>{label}</span>
                {isPinned && <span role="img" aria-label="Pinned" title="Pinned" className="row-pin"><Pin aria-hidden="true" /></span>}
              </span>
              {said}
            </button>
          </SessionInfoPanel>
        )}

        {actions.length > 0 && !isRenaming && (menu ? (
          <Menu>
            <MenuTrigger>
              <button type="button" className="row-act row-menu" aria-label="Actions" title="Actions"><EllipsisVertical aria-hidden="true" /></button>
            </MenuTrigger>
            <MenuContent align="end">
              {actions.map((action) => (
                <MenuItem
                  key={action.id}
                  icon={action.icon}
                  tone={action.tone}
                  title={action.label}
                  {...(action.changes ? changes : {})}
                  onSelect={action.run}
                >
                  {action.label}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : (
          <div className="row-acts">
            {actions.map(({ id, icon: Icon, label: name, run, changes: waits, tone }) => (
              <button
                key={id}
                type="button"
                className="row-act"
                data-tone={tone}
                title={name}
                aria-label={name}
                {...(waits ? changes : {})}
                onClick={(event) => {
                  event.stopPropagation();
                  // These two go with the press, so the row takes the focus they had
                  if (id === 'read' || id === 'stop') event.currentTarget.closest('.agents-row')?.querySelector<HTMLElement>('[data-row]')?.focus();
                  run();
                }}
              >
                <Icon aria-hidden="true" />
              </button>
            ))}
          </div>
        ))}
      </div>

      {/* A refused rename: the reason, where the field begins */}
      {showRenameError && (
        <p id={renameErrorId} role="alert" className="type-small row-error" style={inset} data-kind={agent ? 'agent' : 'chat'}>{renameError}</p>
      )}
    </>
  );
}, arePropsEqual);
