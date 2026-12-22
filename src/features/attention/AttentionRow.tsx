import { memo } from 'react';
import { ChevronRight } from 'lucide-react';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { Pane } from '@/components/ui/Pane';
import { nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import { cn } from '@/lib/utils';
import { kindWord } from './briefCopy';
import { decidingLine, freshnessNote, openLabel, paneFor, type ItemView } from './itemPresentation';
import { ActionButton, ActionError, ActionStrip, StopConfirm } from './AttentionActions';
import { CommandBlock, Evidence, ItemDetail, WhatHappened } from './AttentionCard';
import { commandInSight } from './approvalCommand';
import { variantClass } from './actionStyles';
import type { ReplyConfig } from './AttentionReply';
import { useItemReply } from './useItemReply';
import { useItemActions, type AttentionActionsConfig } from './useAttentionActions';
import { runItemCommand } from './itemCommands';
import { useExpandedKey, useHints, useItemCommands, useLaterMenuOpen, useTriage } from './triage';
import { KeyHint } from './KeyHint';
import { Clocked, NewTag } from './textBits';
import { LaterMenu, type LaterControl } from './LaterMenu';
import { SwipeRow, type SwipeConfig } from './SwipeRow';
import type { AttentionItem, OpenTarget } from './types';
import type { ThreadSummary } from './useAttentionSummaries';

export { Clocked, NewTag, ReasonText } from './textBits';

/**
 * Marks one item seen. It is its own button beside the item's toggle, never inside it, and it
 * only records the key on this device: nothing at the source changes. On desktop it sits with
 * the row's quiet actions, out of sight until the row is hovered or has focus; it stays
 * reachable by keyboard.
 */
export function MarkItemSeenButton({
  item,
  compact,
  onMarkSeen,
  className,
  hint = false,
}: {
  item: AttentionItem;
  compact: boolean;
  onMarkSeen: (item: AttentionItem) => void;
  className?: string;
  /** Shows the e keycap. */
  hint?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={`Mark ${item.title} seen`}
      onClick={(event) => {
        event.stopPropagation();
        onMarkSeen(item);
      }}
      className={cn(
        variantClass('text', compact),
        'shrink-0 text-[0.8rem]',
        compact && 'inline-flex min-h-[44px] items-center',
        className,
      )}
    >
      Mark seen
      <KeyHint show={hint && !compact} k="e" />
    </button>
  );
}

/** The line under a row's title: the failure in one line, or agent, age and kind, and its one measure. */
function MetaLine({ item, view, now, open, inline = false }: { item: AttentionItem; view: ItemView; now: number; open: boolean; inline?: boolean }) {
  const stale = freshnessNote(item);
  // An open row shows the whole error below, so the line under the title says when instead.
  if (!open && (item.kind === 'task-failed' || item.kind === 'cron-failed' || item.kind === 'session-failed')) {
    if (item.detail.error) return <ItemDetail item={item} />;
  }
  const age = timeAgo(item.updatedAt, now);
  const ageWords = age === 'now' ? 'just now' : age;
  // An agent's question is titled with its name already: the line says where and when.
  if (item.kind === 'ask') {
    return (
      <span className={cn(inline ? 'min-w-0 max-w-[70%] shrink truncate' : 'min-w-0 truncate', 'text-[0.8rem] leading-[1.35] text-muted-foreground')}>
        <Clocked text={[item.detail.chatName, ageWords].filter(Boolean).join(' · ')} />
      </span>
    );
  }
  const reasonFirst = item.kind === 'cron-recovered' || item.kind === 'cron-failed' || item.kind === 'session-failed' || item.kind === 'task-failed';
  const parts = reasonFirst ? [view.reason] : [ageWords, kindWord(item)];
  return (
    <span className={cn(inline ? 'min-w-0 max-w-[70%] shrink truncate' : 'min-w-0 truncate', 'text-[0.8rem] leading-[1.35] text-muted-foreground')}>
      {view.ownerName && (
        <>
          <span className={cn('font-display font-semibold', view.hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(view.hue)}>
            {view.ownerName}
          </span>
          {' · '}
        </>
      )}
      <Clocked text={parts.join(' · ')} />
      {item.detail.measure && <span className="font-mono tabular text-foreground">{` · ${item.detail.measure}`}</span>}
      {stale && <span className="text-foreground">{` · ${stale}`}</span>}
    </span>
  );
}

export interface AttentionRowProps {
  item: AttentionItem;
  view: ItemView;
  now: number;
  /** Phone layout: 60px rows and 44px controls. */
  compact: boolean;
  /** The row is open in place. */
  open: boolean;
  onToggle: (item: AttentionItem) => void;
  onOpen: (target: OpenTarget) => void;
  /** Failures and finishes: adds Mark seen. */
  onMarkSeen?: (item: AttentionItem) => void;
  /** Where Mark seen sits: on the row, shown on hover or focus (desktop), or in the open row (phone). */
  markSeenPlacement?: 'row' | 'detail';
  /** Turns on the item's actions. Without it the row only opens. */
  actions?: AttentionActionsConfig;
  replies?: ReplyConfig;
  summary?: ThreadSummary;
  /** Its summary was asked for and has no text yet: the open row's lines shimmer. */
  summaryAwaited?: boolean;
  /** Finished history: the pane stays dark and the hue sits on the name. */
  history?: boolean;
  /**
   * An agent's question the operator has answered from the board: it no longer waits, so its pane
   * is the agent's ordinary one, while Reply stays its outline main action for a follow-up.
   */
  answered?: boolean;
  /** The row takes part in the board's keyboard triage (Failing and Waiting on you). */
  nav?: boolean;
  /** Later, on Waiting and Failing rows: muted text after the main action (in the open row on phones). */
  later?: LaterControl;
  /** Phones: swipe right for the main action, left for Later in 1 hour. */
  swipe?: SwipeConfig;
  /**
   * Phones, for what waits or fails: the row is a card tinted by its state, with the agent and
   * when on top, the title in the serif under it, and its one main action at the right.
   */
  card?: boolean;
}

/** A card row's top line: the agent, then what and when, in a few words. */
function cardMeta(item: AttentionItem, view: ItemView, now: number): string {
  const age = timeAgo(item.updatedAt, now);
  const ageWords = age === 'now' ? 'just now' : `${age} ago`;
  const stale = freshnessNote(item);
  const parts =
    item.kind === 'ask'
      ? [item.detail.chatName, ageWords]
      : item.kind === 'cron-recovered' || item.kind === 'cron-failed' || item.kind === 'session-failed' || item.kind === 'task-failed'
        ? [view.reason]
        : [kindWord(item), ageWords];
  return [...parts, item.detail.measure, stale].filter(Boolean).join(' · ');
}

/**
 * One item as a row: its title, the line its decision rests on (an agent's question, an update's
 * changes, the deciding sentence) shown whole, then agent, age, kind and one measure (or the
 * failure in one line). Its main action is an outline button that keeps its slot at the right
 * whether the row is open or not; for an agent's question that is Reply. Clicking the row opens
 * it in place (the evidence whole, what happened, the other actions and an explicit Open); only
 * Open navigates away.
 */
function sameAttentionRowProps(prev: AttentionRowProps, next: AttentionRowProps): boolean {
  if (
    prev.item !== next.item ||
    prev.now !== next.now ||
    prev.compact !== next.compact ||
    prev.open !== next.open ||
    prev.onToggle !== next.onToggle ||
    prev.onOpen !== next.onOpen ||
    prev.onMarkSeen !== next.onMarkSeen ||
    prev.markSeenPlacement !== next.markSeenPlacement ||
    prev.actions !== next.actions ||
    prev.replies !== next.replies ||
    prev.summary !== next.summary ||
    prev.summaryAwaited !== next.summaryAwaited ||
    prev.history !== next.history ||
    prev.answered !== next.answered ||
    prev.nav !== next.nav ||
    prev.card !== next.card
  ) {
    return false;
  }
  if (
    prev.view.reason !== next.view.reason ||
    prev.view.ownerName !== next.view.ownerName ||
    prev.view.hue !== next.view.hue ||
    prev.view.note !== next.view.note ||
    prev.view.isNew !== next.view.isNew
  ) {
    return false;
  }
  if (Boolean(prev.later) !== Boolean(next.later)) return false;
  if (
    prev.later &&
    next.later &&
    (prev.later.open !== next.later.open ||
      prev.later.now !== next.later.now ||
      Boolean(prev.later.dismiss) !== Boolean(next.later.dismiss))
  ) {
    return false;
  }
  if (Boolean(prev.swipe) !== Boolean(next.swipe)) return false;
  if (
    prev.swipe &&
    next.swipe &&
    (prev.swipe.right?.label !== next.swipe.right?.label ||
      prev.swipe.left?.label !== next.swipe.left?.label)
  ) {
    return false;
  }
  return true;
}

export const AttentionRow = memo(function AttentionRow({
  item,
  view,
  now,
  compact,
  open: openProp,
  onToggle,
  onOpen,
  onMarkSeen,
  markSeenPlacement = 'row',
  actions,
  replies,
  summary: summaryProp,
  summaryAwaited: summaryAwaitedProp = false,
  history = false,
  answered = false,
  nav = false,
  later,
  swipe,
  card = false,
}: AttentionRowProps) {
  const open = useExpandedKey(item.key, openProp);
  const triageReadSummary = useTriage()?.readSummary;
  const fallbackSummary = open && summaryProp === undefined && item.detail.sessionKey ? triageReadSummary?.(item.detail.sessionKey) : undefined;
  const summary = summaryProp ?? fallbackSummary?.summary;
  const summaryAwaited = summaryAwaitedProp || (summaryProp === undefined && Boolean(fallbackSummary?.awaited));
  const laterOpen = useLaterMenuOpen(compact ? undefined : later?.itemKey, compact ? false : Boolean(later?.open));
  const pane = answered ? { state: 'off' as const, label: 'Answered' } : paneFor(item.kind);
  const state = useItemActions(item, actions);
  const primary = state.actions.primary;
  const confirmingStop = primary === 'stop' && state.confirming;
  const reply = useItemReply(item, view, replies, onOpen);
  const failing = pane.state === 'error';
  // Allow waits until the operator can see the whole command: a row title is only its first line or
  // preview, and a long command waits for the open row's command block.
  const hidePrimary = !commandInSight(item);
  const target = item.open;
  const detailId = `attention-row-${item.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const replyMain = item.kind === 'ask' && reply.enabled;
  // Open, the row shows the evidence whole, so the line goes; an agent's question stays.
  const line = open && item.kind !== 'ask' ? undefined : decidingLine(item);

  const hints = useHints(nav ? item.key : undefined) && !compact;
  // A failure with nothing to retry (a run with no task behind it) opens its chat as its main action.
  const openMain = failing && !primary && Boolean(target);

  useItemCommands(nav ? item.key : '', (command) => runItemCommand(command, {
    state,
    open,
    toggle: () => onToggle(item),
    openSource: target ? () => onOpen(target) : undefined,
    markSeen: onMarkSeen ? () => onMarkSeen(item) : undefined,
    reply,
    hidePrimary,
    replyIsMain: replyMain,
    later: later ? () => later.setOpen(true) : undefined,
    dismiss: later?.dismiss,
    openIsMain: openMain,
  }));

  const openButton = (variant: 'outline' | 'text' = 'text') => target && (
    <button type="button" onClick={() => onOpen(target)} className={variantClass(variant, compact)}>
      {openLabel(item)}
      <KeyHint show={hints} k={openMain && variant === 'outline' ? 'a' : 'o'} />
    </button>
  );

  const laterMenu = later && <LaterMenu control={later} compact={compact} hint={hints} align="right" />;

  const asCard = card && compact;
  const cardName = view.ownerName ?? (item.kind === 'ask' ? item.title : undefined);
  const cardTitle = item.kind === 'ask' ? item.detail.ask ?? item.title : item.title;
  const cardLine = item.kind === 'ask' || open ? undefined : decidingLine(item);
  const cardButton = asCard && (
    <button
      type="button"
      data-testid="attention-row"
      data-nav-head=""
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={() => onToggle(item)}
      className="flex min-h-[60px] min-w-0 flex-1 cursor-pointer flex-col justify-center gap-0.5 rounded-[3px] py-1.5 pl-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[0.8rem] text-muted-foreground">
        <Pane state={pane.state} size="sm" hue={pane.state === 'off' ? view.hue : undefined} label={pane.label} className="shrink-0" />
        {cardName && (
          <span
            // An agent's question is titled with its agent, as on desktop; the question is its line.
            data-testid={item.kind === 'ask' ? 'attention-row-title' : undefined}
            className={cn('shrink-0 font-display text-[0.867rem] font-semibold', view.hue ? 'name-hued' : 'text-foreground')}
            style={nameHueStyle(view.hue)}
          >
            {cardName}
          </span>
        )}
        <span className="min-w-0 truncate">
          <Clocked text={cardMeta(item, view, now)} />
        </span>
        {view.isNew && <NewTag />}
      </span>
      <span
        data-testid={item.kind === 'ask' ? 'attention-row-text' : 'attention-row-title'}
        className={cn(
          'min-w-0 text-foreground',
          item.kind === 'approval'
            ? cn('font-mono text-[0.867rem] leading-snug [overflow-wrap:anywhere]', hidePrimary ? 'line-clamp-2' : 'whitespace-pre-wrap')
            : cn('text-[1rem] font-medium leading-snug', !open && 'line-clamp-2'),
        )}
      >
        {cardTitle}
      </span>
      {cardLine && (
        <span data-testid="attention-row-text" className="min-w-0 truncate text-[0.867rem] leading-snug text-foreground">
          {cardLine}
        </span>
      )}
      {failing && !open && item.detail.error && (
        <span className="min-w-0 truncate font-mono text-[0.8rem] text-muted-foreground">{item.detail.error}</span>
      )}
    </button>
  );

  const toggleButton = cardButton || (
    <button
      type="button"
      data-testid="attention-row"
      data-nav-head=""
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={() => onToggle(item)}
      className={cn(
        'flex min-w-0 flex-1 cursor-pointer items-center text-left transition-colors duration-[120ms] ease-[var(--switch-ease)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        compact
          ? 'min-h-[60px] gap-3 py-1.5 pl-4 leading-snug hover:bg-raised'
          // The whole head lights as one, so the quiet actions can sit over its end on Raised.
          : cn('min-h-[2.933rem] gap-2.5 rounded-[3px] py-1 pl-1 pr-1 leading-[1.35] group-hover/head:bg-raised group-has-[:focus-visible]/head:bg-raised', hints && 'bg-raised'),
      )}
    >
      <Pane state={pane.state} hue={pane.state === 'off' && !history ? view.hue : undefined} label={pane.label} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span
            data-testid="attention-row-title"
            // Phones give the title two lines; the desktop keeps one. A question is titled with its agent's name.
            // An approval whose title is its whole command wraps whole, so what Allow allows is in sight.
            className={cn(
              'min-w-0 flex-1',
              item.kind === 'approval' && !hidePrimary
                ? cn('whitespace-pre-wrap [overflow-wrap:anywhere]', compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]')
                : compact ? 'line-clamp-2 text-[1rem] leading-snug' : 'truncate text-[0.867rem]',
              item.kind === 'approval' && 'font-mono text-[0.8rem]',
              item.kind === 'ask' ? cn('font-display font-semibold', view.hue ? 'name-hued' : 'text-foreground') : 'text-foreground',
            )}
            style={item.kind === 'ask' ? nameHueStyle(view.hue) : undefined}
          >
            {item.title}
          </span>
          {actions?.night && failing && <span className="desk-source">
            {item.source === 'tasks' ? 'Task' : item.source === 'crons' ? 'Cron' : 'Chat'}
          </span>}
          {view.isNew && <NewTag />}
        </span>
        {line ? (
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span
              data-testid="attention-row-text"
              // The sentence gives way before the meta beside it: who, how long, what kind and its
              // pull request are what a row is told apart by, and the sentence is whole once it opens.
              // The factor is this large so the meta's share of the squeeze rounds to nothing: even
              // a fraction of a pixel would put an ellipsis over its last characters.
              className={cn('min-w-0 shrink-[100000] text-[0.867rem] leading-[1.35] text-foreground', !open && 'truncate')}
            >
              {line}
            </span>
            <span aria-hidden="true" className="shrink-0 text-[0.8rem] text-muted-foreground">·</span>
            <MetaLine item={item} view={view} now={now} open={open} inline />
          </span>
        ) : (
          <MetaLine item={item} view={view} now={now} open={open} />
        )}
      </span>
      {/* The whole row opens on a phone, so the chevron gives its width back to the title. */}
      {!compact && (
        <ChevronRight
          size={16}
          aria-hidden="true"
          data-testid="attention-row-chevron"
          className={cn('shrink-0 text-muted-foreground transition-transform duration-[120ms] ease-[var(--switch-ease)]', open && 'rotate-90')}
        />
      )}
    </button>
  );

  // The main action keeps one slot open or closed; Allow waits for the open row's full command.
  const showPrimary = Boolean(primary && !confirmingStop && !(hidePrimary && !open));
  const hasMainAction = showPrimary || replyMain || openMain;
  const collapseMainSlot = Boolean(history && !hasMainAction);
  const mainAction = (
    <>
      {showPrimary && primary && (
        <ActionButton state={state} action={primary} variant="outline" compact={compact} />
      )}
      {replyMain && reply.button(compact, hints, 'outline', () => {
        if (!open) onToggle(item);
      })}
      {openMain && openButton('outline')}
    </>
  );
  const markSeenInRow = onMarkSeen && markSeenPlacement === 'row' && !open;

  const head = compact ? (
    <div className={cn('flex min-w-0 items-center gap-2', asCard ? 'pr-2.5' : 'pr-3')}>
      {toggleButton}
      {mainAction}
      {markSeenInRow && <MarkItemSeenButton item={item} compact={compact} onMarkSeen={onMarkSeen} />}
    </div>
  ) : (
    // On desktop the head is a grid: the row, then a fixed slot whose right edge every main
    // action ends on, so chevrons fall in one column. History rows with no main action collapse
    // the empty slot so their chevrons align with Done today. The quiet actions (Open, Later, Mark
    // seen) come forward on hover or focus over the end of the row, left of the chevron, on the
    // head's Raised ground; nothing moves when they show.
    <div
      className={cn(
        'group/head attention-row-head relative grid min-w-0 items-center',
        collapseMainSlot ? 'grid-cols-[minmax(0,1fr)]' : 'grid-cols-[minmax(0,1fr)_var(--attention-main)] gap-2 pr-1',
      )}
    >
      {toggleButton}
      {!collapseMainSlot && (
        <div data-testid="attention-row-main" className="flex min-w-0 items-center justify-end">{mainAction}</div>
      )}
      {(laterMenu || markSeenInRow || (failing && !openMain && !open && target)) && (
        <div
          data-testid="attention-row-quiet"
          className={cn(
            'attention-row-quiet absolute inset-y-0 flex items-center gap-3 rounded-r-[3px] bg-raised pl-3 pr-1 transition-opacity duration-[120ms] ease-[var(--switch-ease)]',
            // An open Later menu hangs below the row: above the sticky Ask dock (z-20), not under it.
            laterOpen ? 'z-30' : 'z-20',
            hints || laterOpen
              ? 'opacity-100'
              : 'pointer-events-none opacity-0 group-hover/head:pointer-events-auto group-hover/head:opacity-100 group-has-[:focus-visible]/head:pointer-events-auto group-has-[:focus-visible]/head:opacity-100',
          )}
        >
          {failing && !openMain && !open && <span data-quiet-open="" className="attention-quiet-open">{openButton()}</span>}
          {laterMenu}
          {markSeenInRow && <MarkItemSeenButton item={item} compact={compact} onMarkSeen={onMarkSeen} hint={hints} />}
        </div>
      )}
    </div>
  );

  return (
    <div
      data-testid="attention-item"
      data-kind={actions?.night ? item.kind : undefined}
      data-nav-key={nav ? item.key : undefined}
      data-jump={`${item.source}:${item.sourceId}`}
      data-agent={item.ownerId ?? (item.detail.sessionKey ? getSessionAgentId(item.detail.sessionKey) ?? undefined : undefined)}
      data-at={item.updatedAt}
      data-nav-current={hints || undefined}
      data-tone={asCard ? (failing ? 'failing' : pane.state === 'operator' ? 'waiting' : undefined) : undefined}
      className={cn(
        'group flex min-w-0 flex-col',
        asCard ? 'attention-card' : compact && 'border-b border-border',
        // The item the keys act on: a quiet ring around the whole row, under the toggle's own.
        hints && 'rounded-[3px] outline-1 outline-offset-1 outline-border',
      )}
    >
      {swipe ? <SwipeRow config={swipe}>{head}</SwipeRow> : head}

      {open && (
        <div
          id={detailId}
          data-testid="attention-row-detail"
          className={cn('flex min-w-0 flex-col gap-2.5 pb-3 pt-1 [overflow-wrap:anywhere]', asCard ? 'px-3' : compact ? 'px-4' : 'pl-[2.1rem] pr-1')}
        >
          {actions?.night && failing && (
            <div className="desk-incident">
              <strong>{item.source === 'tasks' ? 'Task failed' : item.source === 'crons' ? 'Cron failed' : 'Chat failed'}</strong>
              {view.ownerName && <span>{view.ownerName}</span>}
              <time>{new Date(item.updatedAt).toLocaleString()}</time>
            </div>
          )}
          {item.kind === 'approval' && <CommandBlock item={item} />}
          <ItemDetail item={item} full />
          <Evidence item={item} note={view.note} compact={compact} onOpen={onOpen} />
          <WhatHappened summary={summary} awaiting={summaryAwaited} />
          <ActionStrip
            state={state}
            compact={compact}
            omitPrimary
            extra={(
              <>
                {!replyMain && reply.button(compact, hints)}
                {!openMain && openButton()}
                {compact && laterMenu}
              </>
            )}
            trailing={onMarkSeen && (
              <MarkItemSeenButton item={item} compact={compact} onMarkSeen={onMarkSeen} hint={hints} />
            )}
            field={reply.fieldOpen ? reply.field(compact) : undefined}
          />
        </div>
      )}

      {!open && (confirmingStop || state.error) && (
        <div className={cn('flex flex-col gap-1 pb-2', asCard ? 'px-3' : compact ? 'px-4' : 'pl-[2.1rem] pr-1')}>
          {confirmingStop && <StopConfirm state={state} compact={compact} />}
          {state.error && <ActionError message={state.error} />}
        </div>
      )}
      {reply.panel(compact, asCard ? 'mx-3 mb-2' : compact ? 'mx-4 mb-2' : 'mb-2 ml-[2.1rem]')}
    </div>
  );
}, sameAttentionRowProps);
