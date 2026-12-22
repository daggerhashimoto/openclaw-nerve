import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { TreeNode } from './sessionTree';
import type { GranularAgentState } from '@/types';
import { fmtK } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { AnimatedNumber } from '@/components/ui/AnimatedNumber';
import { MetaSwap } from '@/components/ui/MetaSwap';
import { MorphPane } from '@/components/ui/MorphPane';
import { paneActivity, paneActivityLabel, paneStateLabel, sessionPaneState, type PaneState } from '@/lib/paneState';
import { getStatusMeta } from './statusUtils';
import { RunRetryText } from './RunRetryText';
import { ChevronRight, ChevronDown, EllipsisVertical, MailCheck, Palette, PenLine, Pin, PinOff, SlidersHorizontal, Square, Trash2 } from 'lucide-react';
import { SessionInfoPanel } from './SessionInfoPanel';
import { AGENT_HUES } from '@/lib/agentColors';

/** How long the pointer rests on a row before its room starts loading; passing over rows loads nothing. */
const PREFETCH_HOVER_MS = 80;

const GHOST_ACTION = 'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-0 bg-transparent text-muted-foreground transition-colors duration-[120ms] hover:text-foreground';
const GHOST_DANGER = 'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-0 bg-transparent text-muted-foreground transition-colors duration-[120ms] hover:text-destructive';

interface SessionNodeProps {
  node: TreeNode;
  isActive: boolean;
  isGrowing: boolean;
  running: boolean;
  /** Optional pre-resolved pane state from SessionList (shared with fleet counts). */
  paneState?: PaneState;
  activityTokens: number;
  label: string;
  isExpanded: boolean;
  hasChildren: boolean;
  isRootAgent: boolean;
  isSubagent: boolean;
  isCron: boolean;
  isCronRun: boolean;
  isUnread: boolean;
  night?: boolean;
  childCount?: number;
  branchSummary?: string;
  preview?: string;
  onMarkRead?: (key: string) => void;
  /** The agent waits on an ask_user answer: the row says so even while the run is open. */
  isAwaitingAnswer?: boolean;
  /** The operator pinned this row to the top of its siblings (pinnedSessions.ts). */
  isPinned?: boolean;
  isRenaming: boolean;
  renameValue: string;
  /** Why the gateway refused the last rename of this row; set only on the row being renamed. */
  renameError?: string | null;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  granularStatus?: GranularAgentState;
  /** Identity hue for this row's pane (already shaded for depth). */
  hue?: string;
  /** Root agent id this row belongs to; root rows can pick the family's hue. */
  agentId?: string | null;
  onPickColor?: (agentId: string, hex: string) => void;
  onSelect: (key: string) => void;
  /** The row is about to be chosen: its room can start loading. */
  onPrefetch?: (key: string) => void;
  onToggleExpand: (key: string) => void;
  onDelete?: (key: string, label: string) => void;
  /** What the delete button says; top-level agent rows say "Remove agent". */
  deleteLabel?: string;
  onStartRename?: (key: string, label: string) => void;
  onTogglePin?: (key: string) => void;
  /** Opens the agent's models and efforts; offered on root rows. */
  onOpenModels?: (agentId: string) => void;
  onAbort?: (key: string) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameBlur: () => void;
  onRenameCancel: () => void;
  /** Compact mode for mobile/topbar dropdown; uses kebab actions instead of hover actions. */
  compact?: boolean;
}

function arePropsEqual(prev: SessionNodeProps, next: SessionNodeProps): boolean {
  return (
    prev.node.key === next.node.key &&
    prev.node.session === next.node.session &&
    prev.node.depth === next.node.depth &&
    prev.isActive === next.isActive &&
    prev.isGrowing === next.isGrowing &&
    prev.running === next.running &&
    prev.paneState === next.paneState &&
    prev.activityTokens === next.activityTokens &&
    prev.label === next.label &&
    prev.isExpanded === next.isExpanded &&
    prev.hasChildren === next.hasChildren &&
    prev.isRootAgent === next.isRootAgent &&
    prev.isSubagent === next.isSubagent &&
    prev.isCron === next.isCron &&
    prev.isCronRun === next.isCronRun &&
    prev.isUnread === next.isUnread &&
    prev.night === next.night &&
    prev.childCount === next.childCount &&
    prev.branchSummary === next.branchSummary &&
    prev.preview === next.preview &&
    prev.onMarkRead === next.onMarkRead &&
    prev.onToggleExpand === next.onToggleExpand &&
    prev.isAwaitingAnswer === next.isAwaitingAnswer &&
    prev.isPinned === next.isPinned &&
    prev.isRenaming === next.isRenaming &&
    prev.renameValue === next.renameValue &&
    prev.renameError === next.renameError &&
    prev.granularStatus === next.granularStatus &&
    prev.hue === next.hue &&
    prev.agentId === next.agentId &&
    prev.compact === next.compact &&
    prev.deleteLabel === next.deleteLabel &&
    // Rename, Pin, Delete, and Abort are offered by handler presence, so a handler coming or going must re-render
    Boolean(prev.onStartRename) === Boolean(next.onStartRename) &&
    Boolean(prev.onTogglePin) === Boolean(next.onTogglePin) &&
    Boolean(prev.onOpenModels) === Boolean(next.onOpenModels) &&
    Boolean(prev.onDelete) === Boolean(next.onDelete) &&
    Boolean(prev.onAbort) === Boolean(next.onAbort)
  );
}

/** Single session row in the agents tree: a lit pane, the name, its meta, and hover actions. */
export const SessionNode = memo(function SessionNode({
  node,
  isActive,
  running,
  paneState: paneStateProp,
  activityTokens,
  label,
  isExpanded,
  hasChildren,
  isRootAgent,
  isSubagent,
  isCron,
  isCronRun,
  isUnread, night, childCount, branchSummary, preview, onMarkRead,
  isAwaitingAnswer = false,
  isPinned = false,
  isRenaming,
  renameValue,
  renameError,
  renameInputRef,
  granularStatus,
  hue,
  agentId,
  onPickColor,
  onSelect,
  onPrefetch,
  onToggleExpand,
  onDelete,
  deleteLabel = 'Delete session',
  onStartRename,
  onTogglePin,
  onOpenModels,
  onAbort,
  onRenameChange,
  onRenameCommit,
  onRenameBlur,
  onRenameCancel,
  compact = false,
}: SessionNodeProps) {
  const { session, key: sessionKey, depth } = node;
  const renameErrorId = useId();

  const handleSelect = useCallback(() => onSelect(sessionKey), [onSelect, sessionKey]);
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
  const handleToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleExpand(sessionKey);
  }, [onToggleExpand, sessionKey]);

  const handleDeleteClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onDelete?.(sessionKey, label);
  }, [onDelete, sessionKey, label]);

  const handleRenameClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onStartRename?.(sessionKey, label);
  }, [onStartRename, sessionKey, label]);

  const handleAbortClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onAbort?.(sessionKey);
  }, [onAbort, sessionKey]);

  const handlePinClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onTogglePin?.(sessionKey);
  }, [onTogglePin, sessionKey]);

  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);

  // sessions.patch accepts a label on any session the gateway lists, so every row can be renamed.
  const canRename = Boolean(onStartRename);
  // SessionList withholds onDelete for sessions the gateway refuses to delete (sessionDeletion.ts).
  const canDelete = Boolean(onDelete);
  const hasAbortAction = Boolean(onAbort && running);
  const hasRenameAction = canRename && !isRenaming;
  const hasDeleteAction = canDelete;
  const hasColorAction = Boolean(isRootAgent && agentId && onPickColor);
  // Pins live in this browser, so every row can be pinned.
  const hasPinAction = Boolean(onTogglePin);
  const hasModelsAction = Boolean(isRootAgent && agentId && onOpenModels);
  const hasActions = hasAbortAction || hasRenameAction || hasDeleteAction || hasColorAction || hasPinAction || hasModelsAction || (night && isUnread && onMarkRead);

  // Agent colour: a strip of the seven identity hues, opened from a root row's actions
  const [hueOpen, setHueOpen] = useState(false);
  const hueRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!hueOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (hueRef.current?.contains(event.target as Node)) return;
      setHueOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Used up here, so the app's own Escape (which stops a running reply) stands down.
      event.preventDefault();
      setHueOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    // Capture phase, so a menu open inside a panel or drawer closes before it.
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey, true);
    };
  }, [hueOpen]);

  const handleHueToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setHueOpen(prev => !prev);
  }, []);

  const handlePickHue = useCallback((e: React.MouseEvent, hex: string) => {
    e.stopPropagation();
    if (agentId) onPickColor?.(agentId, hex);
    setHueOpen(false);
    setActionsOpen(false);
  }, [agentId, onPickColor]);

  const hueSwatches = (
    <div ref={hueRef} role="group" aria-label="Agent colour" className="flex items-center gap-1 px-1">
      {AGENT_HUES.map((option) => {
        const current = hue === option.hex;
        return (
          <button
            key={option.hex}
            type="button"
            title={option.name}
            aria-label={current ? `${option.name}, current` : option.name}
            aria-pressed={current}
            className={cn('hue-swatch', current && 'hue-swatch-current')}
            style={{ '--swatch': option.hex } as React.CSSProperties}
            onClick={(e) => handlePickHue(e, option.hex)}
          />
        );
      })}
    </div>
  );

  const pinLabel = isPinned ? 'Unpin session' : 'Pin session';

  const colorButton = hasColorAction && (
    <button
      type="button"
      onClick={handleHueToggle}
      title="Agent colour"
      aria-label="Agent colour"
      aria-expanded={hueOpen}
      className={GHOST_ACTION}
    >
      <Palette size={14} aria-hidden="true" />
    </button>
  );

  const modelsButton = hasModelsAction && (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setActionsOpen(false);
        if (agentId) onOpenModels?.(agentId);
      }}
      title="Model and effort"
      aria-label="Model and effort"
      className={GHOST_ACTION}
    >
      <SlidersHorizontal size={14} aria-hidden="true" />
    </button>
  );

  useEffect(() => {
    if (!compact || !actionsOpen) return;

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (actionsRef.current?.contains(target)) return;
      setActionsOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Used up here so Escape closes the compact menu instead of aborting an active reply.
      event.preventDefault();
      setActionsOpen(false);
    };

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [compact, actionsOpen]);

  const handleKebabToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setActionsOpen(prev => !prev);
  }, []);

  const handleAbortFromMenu = useCallback((e: React.MouseEvent) => {
    handleAbortClick(e);
    setActionsOpen(false);
  }, [handleAbortClick]);

  const handlePinFromMenu = useCallback((e: React.MouseEvent) => {
    handlePinClick(e);
    setActionsOpen(false);
  }, [handlePinClick]);

  const handleRenameFromMenu = useCallback((e: React.MouseEvent) => {
    handleRenameClick(e);
    setActionsOpen(false);
  }, [handleRenameClick]);

  const handleDeleteFromMenu = useCallback((e: React.MouseEvent) => {
    handleDeleteClick(e);
    setActionsOpen(false);
  }, [handleDeleteClick]);

  // One pane per row, derived via the shared fleet pane helper.
  const paneState = paneStateProp ?? sessionPaneState(session, {
    busyState: running ? { [sessionKey]: true } : undefined,
    unreadSessions: isUnread ? { [sessionKey]: true } : undefined,
    agentStatus: !(isCron || isCronRun) && granularStatus ? { [sessionKey]: granularStatus } : undefined,
    awaitingSessions: isAwaitingAnswer ? { [sessionKey]: true } : undefined,
  });
  const isLive = paneState === 'live';
  // What the work is while the pane is live: thinking, writing or a tool call. Cron rows have no
  // granular status, so they keep the plain live pane.
  const activity = isLive && granularStatus && !(isCron || isCronRun) ? paneActivity(granularStatus) : null;

  // Secondary meta: what the agent is doing while live (the tool and what it does), otherwise the kind of session or its model
  const kindLabel = isSubagent
    ? 'subagent'
    : isCron
      ? 'cron'
      : isCronRun
        ? 'cron run'
        : session.model?.split('/').pop();
  const retry = isLive && !(isCron || isCronRun) ? granularStatus?.retry : undefined;
  const liveMeta = isLive && granularStatus && !(isCron || isCronRun) ? getStatusMeta(granularStatus) : null;
  const progress = liveMeta?.name
    ? [liveMeta.name, liveMeta.text].filter(Boolean).join(' · ')
    : activity === 'streaming' ? 'Writing a reply' : activity === 'thinking' ? 'Thinking' : 'Running';
  const detail = night && (isLive ? progress : isAwaitingAnswer ? 'Waiting for your answer' : (isUnread && preview) || branchSummary);
  const meta = detail ? null : liveMeta ?? (kindLabel ? { text: kindLabel } : null);
  const readAction = night && isUnread && onMarkRead && (
    <button type="button" title="Mark as read" aria-label="Mark as read" className={GHOST_ACTION}
      onClick={() => { onMarkRead(sessionKey); setActionsOpen(false); }}><MailCheck size={14} /></button>
  );

  // A dark room does not announce itself: idle rows say nothing on the right, so a
  // "waiting on you" or a live token count stands out the moment it appears.
  const stateText = paneState === 'operator'
    ? night ? (isAwaitingAnswer ? 'Waiting' : 'Unread') : 'waiting on you'
    : paneState === 'error'
      ? 'error'
      : null;

  // Indentation: 16px per depth level. The chevron gutter is always reserved so the panes line up.
  const inset = night ? Math.min(depth, 5) : depth;
  const indent = inset * 16;

  // Tree guide: a 1px rule dropping from the parent's chevron
  const treeGuide = depth > 0 && (
    <span
      aria-hidden="true"
      className="absolute top-0 bottom-0 w-px bg-border"
      style={{ left: `${(inset - 1) * 16 + 11}px` }}
    />
  );
  const showRenameError = isRenaming && Boolean(renameError);

  return (
    <>
    <div
      className={cn(
        '@container group relative flex w-full items-center text-[0.867rem] transition-colors duration-[120ms] hover:bg-raised',
        compact ? 'min-h-8' : 'min-h-[var(--row-unit)]',
        isActive && 'bg-raised',
      )}
      /* The open room's row takes a tint of its family colour */
      style={isActive && hue ? { backgroundColor: `color-mix(in srgb, ${hue} 14%, var(--color-raised))` } : undefined}
    >
      {treeGuide}
      {night && depth > 0 && <span aria-hidden="true" className="night-branch" style={{ left: indent - 5 }} />}

      {/* Collapse/expand chevron sits as a sibling of the row button so interactive controls are never nested */}
      {hasChildren ? (
        <button
          type="button"
          onClick={handleToggle}
          className="flex size-3.5 shrink-0 cursor-pointer items-center justify-center self-center border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
          style={{ marginLeft: `${indent + 4}px`, alignItems: 'center' }}
          aria-expanded={night ? isExpanded : undefined}
          aria-label={isExpanded ? 'Collapse' : 'Expand'}
        >
          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      ) : isRenaming && (
        <span
          aria-hidden="true"
          className="w-3.5 shrink-0"
          style={{ marginLeft: `${indent + 4}px` }}
        />
      )}

      {isRenaming ? (
        <div
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2 self-stretch pl-1.5',
            compact ? 'pr-1' : 'pr-2.5',
          )}
        >
          <MorphPane
            state={paneState}
            activity={activity}
            toolSeq={granularStatus?.toolSeq}
            tokens={activityTokens}
            hue={hue}
            label={isLive
              ? retry?.message ?? paneActivityLabel(activity, granularStatus?.toolName)
              : paneState === 'off' ? paneStateLabel(paneState) : undefined}
          />
          <input
            ref={renameInputRef}
            type="text"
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
            className="h-6 min-w-0 flex-1 rounded-[3px] border border-input bg-background px-1.5 text-[0.867rem] text-foreground focus:border-ring focus:outline-none aria-invalid:border-destructive"
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={handleSelect}
          onPointerEnter={prefetchSoon}
          onPointerLeave={cancelPrefetch}
          onPointerDown={prefetchNow}
          onFocus={prefetchSoon}
          onBlur={cancelPrefetch}
          aria-current={isActive ? 'true' : undefined}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch border-0 bg-transparent pl-1.5 text-left',
            compact ? 'pr-1' : 'pr-2.5'
          )}
          /* With no chevron beside it, the row's own button covers the indent and the empty gutter */
          style={hasChildren ? undefined : { paddingLeft: `calc(${indent + 4}px + 1.25rem)` }}
        >
          <MorphPane
            state={paneState}
            activity={activity}
            toolSeq={granularStatus?.toolSeq}
            tokens={activityTokens}
            hue={hue}
            label={isLive
              ? retry?.message ?? paneActivityLabel(activity, granularStatus?.toolName)
              : paneState === 'off' ? paneStateLabel(paneState) : undefined}
          />

          <SessionInfoPanel session={node.session} running={running}>
            <span className="flex min-w-0 items-baseline gap-2">
              <span className={cn(
                'min-w-0 shrink cursor-pointer truncate',
                isCronRun ? 'text-muted-foreground' : 'text-foreground',
                // Agents are named in the display face; their sessions stay in the reading face
                depth === 0 ? 'font-display font-semibold' : isActive && 'font-medium',
              )}>
                {label}
              </span>
              {night && hasChildren && <small className="night-family-count" title={childCount + ' direct children'}>{childCount}</small>}
              {retry && !detail ? (
                <RunRetryText retry={retry} short className={cn('min-w-0 shrink-[3] truncate text-[0.8rem]', isActive ? 'text-foreground/85' : 'text-muted-foreground')} />
              ) : meta && (
                <MetaSwap
                  name={meta.name}
                  text={meta.text}
                  className={cn(
                    'min-w-0 text-[0.8rem]',
                    isActive ? 'text-foreground/85' : 'text-muted-foreground',
                    // Let secondary meta shrink before the session label collapses; hide idle meta when right-side state text competes in a narrow sidebar.
                    liveMeta
                      ? 'shrink-[3]'
                      : stateText
                        ? 'hidden shrink-[100] @[280px]:grid'
                        : 'shrink-[100]',
                  )}
                />
              )}
              {/* A pinned row says so quietly after its meta: muted, no colour, nothing moves */}
              {isPinned && (
                <span role="img" aria-label="Pinned" title="Pinned" className="flex shrink-0 self-center text-muted-foreground">
                  <Pin size={11} aria-hidden="true" />
                </span>
              )}
            </span>
            {detail && (retry
              ? <span className="night-preview" data-live={isLive}><RunRetryText retry={retry} short /></span>
              : <span className="night-preview" data-live={isLive} title={detail}>{detail}</span>)}
          </SessionInfoPanel>

          {/* Right-aligned state: live work shows its token count, unread waits on you, otherwise idle */}
          {isLive && session.totalTokens != null ? (
            <AnimatedNumber
              value={activityTokens}
              format={fmtK}
              className="shrink-0 pl-1 text-right font-mono text-[0.8rem] tabular text-live-text"
              duration={700}
            />
          ) : stateText ? (
            <span
              className={cn(
                'shrink-0 whitespace-nowrap pl-1 text-right text-[0.8rem]',
                paneState === 'operator' && 'text-operator-text',
                paneState === 'error' && 'text-destructive',
              )}
              title={isAwaitingAnswer && paneState === 'operator' ? 'A question is waiting on you' : undefined}
            >
              {stateText}
            </span>
          ) : null}
        </button>
      )}

      {compact ? (
        hasActions && (
          <div ref={actionsRef} className="flex shrink-0 items-center gap-0.5 pr-1">
            {actionsOpen && (hueOpen ? hueSwatches : (
              <>
                {hasAbortAction && (
                  <button
                    type="button"
                    onClick={handleAbortFromMenu}
                    title="Abort session"
                    className={GHOST_DANGER}
                  >
                    <Square size={14} aria-hidden="true" />
                  </button>
                )}
                {readAction}
                {modelsButton}
                {colorButton}
                {hasPinAction && (
                  <button
                    type="button"
                    onClick={handlePinFromMenu}
                    title={pinLabel}
                    aria-label={pinLabel}
                    className={GHOST_ACTION}
                  >
                    {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                  </button>
                )}
                {hasRenameAction && (
                  <button
                    type="button"
                    onClick={handleRenameFromMenu}
                    title="Rename session"
                    className={GHOST_ACTION}
                  >
                    <PenLine size={14} aria-hidden="true" />
                  </button>
                )}
                {hasDeleteAction && (
                  <button
                    type="button"
                    onClick={handleDeleteFromMenu}
                    title={deleteLabel}
                    className={GHOST_DANGER}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                )}
              </>
            ))}

            <button
              type="button"
              onClick={handleKebabToggle}
              title="Session actions"
              aria-label="Session actions"
              aria-expanded={actionsOpen}
              className={cn(GHOST_ACTION, actionsOpen && 'bg-raised text-foreground')}
            >
              <EllipsisVertical size={14} aria-hidden="true" />
            </button>
          </div>
        )
      ) : (
        /* Hover and focus actions; abort is available for all running sessions */
        <div className={cn(
          'absolute top-1/2 right-1 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-[3px] bg-raised opacity-0 transition-opacity duration-[120ms] group-focus-within:opacity-100 group-hover:opacity-100',
          hueOpen && 'opacity-100',
        )}>
          {hueOpen ? hueSwatches : (<>
          {hasAbortAction && (
            <button
              type="button"
              onClick={handleAbortClick}
              title="Abort session"
              className={GHOST_DANGER}
            >
              <Square size={14} aria-hidden="true" />
            </button>
          )}
          {readAction}
          {modelsButton}
          {colorButton}
          {hasPinAction && (
            <button
              type="button"
              onClick={handlePinClick}
              title={pinLabel}
              aria-label={pinLabel}
              className={GHOST_ACTION}
            >
              {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            </button>
          )}
          {hasRenameAction && (
            <button
              type="button"
              onClick={handleRenameClick}
              title="Rename session"
              className={GHOST_ACTION}
            >
              <PenLine size={14} aria-hidden="true" />
            </button>
          )}
          {hasDeleteAction && (
            <button
              type="button"
              onClick={handleDeleteClick}
              title={deleteLabel}
              className={GHOST_DANGER}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          )}
          </>)}
        </div>
      )}
    </div>

    {/* A refused rename: one more line on the row unit, the reason set under the field */}
    {showRenameError && (
      <div
        className={cn('relative flex w-full items-center gap-2', compact ? 'min-h-8 pr-1' : 'min-h-[var(--row-unit)] pr-2.5')}
        style={{ paddingLeft: `${indent + 4}px` }}
      >
        {treeGuide}
        {/* The row's chevron gutter and pane slot, held empty so the reason starts where the field does */}
        <span aria-hidden="true" className="-mr-0.5 w-3.5 shrink-0" />
        <span aria-hidden="true" className="w-[0.933rem] shrink-0" />
        <p id={renameErrorId} role="alert" title={renameError ?? undefined} className="min-w-0 truncate text-[0.8rem] text-destructive">
          {renameError}
        </p>
      </div>
    )}
    </>
  );
}, arePropsEqual);
