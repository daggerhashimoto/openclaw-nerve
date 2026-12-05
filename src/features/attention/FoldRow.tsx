/**
 * A fold of same-kind requests as one Two-Line Row: the agent's name and what is waiting ("Linus
 * · 6 reviews ready"), the newest titles as one muted line, and the outline main action that
 * takes them all ("Approve all 6"). It opens in place to list every item as its own row with its
 * own actions. An approvals fold offers "Allow all" only once it is open, so every command is in
 * sight first (as a single approval's Allow waits for its full command).
 */

import { ChevronRight } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { nameHueStyle } from '@/lib/agentColors';
import { cn } from '@/lib/utils';
import { variantClass } from './actionStyles';
import { foldActionLabel, foldTitles, foldWords, type Fold } from './folds';
import { KeyHint } from './KeyHint';
import { useHints, useItemCommands } from './triage';

export function FoldRow({
  fold,
  who,
  hue,
  compact,
  open,
  inSight = true,
  onToggle,
  onReveal,
  /** Takes every item at once; absent when the items have no such action (tasks turned off). */
  onAll,
  card = false,
  children,
}: {
  fold: Fold;
  who: string;
  hue?: string;
  compact: boolean;
  open: boolean;
  /** Every item's command is in sight (always true for folds that are not approvals). */
  inSight?: boolean;
  onToggle: () => void;
  /** Opens the items whose commands a collapsed row cannot show whole. */
  onReveal?: () => void;
  onAll?: () => void;
  /** Phones: the fold is a card among the cards of what waits, its items flat rows inside it. */
  card?: boolean;
  /** The items, each as its own row, shown while the fold is open. */
  children: React.ReactNode;
}) {
  const count = fold.items.length;
  const hints = useHints(fold.key) && !compact;
  const detailId = `attention-fold-${fold.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  // Allow all waits until every command shows: the fold open, and every item either short enough
  // to show whole in its collapsed row or open on its command block.
  const showAll = onAll && (fold.kind !== 'approval' || (open && inSight));

  useItemCommands(fold.key, (command) => {
    if (command === 'toggle') {
      onToggle();
      return true;
    }
    if (command === 'primary') {
      // Like Stop's second s: the first a opens the fold so every item is in sight, the second
      // takes them all. A tap on the button stays one tap; its receipt holds a longer undo.
      // Open with a command still out of sight, it opens those items first.
      if (!open) onToggle();
      else if (showAll) onAll!();
      else if (onAll && !inSight && onReveal) onReveal();
      else onToggle();
      return true;
    }
    return false;
  });

  const toggle = (
    <button
      type="button"
      data-nav-head=""
      data-testid="attention-fold-toggle"
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={onToggle}
      className={cn(
        'flex min-w-0 flex-1 cursor-pointer items-center text-left transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        compact
          ? cn('min-h-[60px] gap-3 py-2', card ? 'pl-3' : 'pl-4 hover:bg-raised')
          : cn('min-h-[44px] gap-2.5 rounded-[3px] py-1.5 pl-1 pr-1 group-hover/head:bg-raised group-has-[:focus-visible]/head:bg-raised', hints && 'bg-raised'),
      )}
    >
      <Pane state="operator" label="Waiting on you" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span data-testid="attention-fold-title" className={cn('min-w-0 truncate text-foreground', compact ? 'text-[1rem] leading-snug' : 'text-[0.867rem]')}>
          <span className={cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>{who}</span>
          {` · ${foldWords(fold, count)}`}
        </span>
        {!open && (
          <span className="min-w-0 truncate text-[0.8rem] text-muted-foreground">{foldTitles(fold)}</span>
        )}
      </span>
      {!compact && (
        <ChevronRight size={16} aria-hidden="true" data-testid="attention-row-chevron" className={cn('shrink-0 text-muted-foreground transition-transform duration-[120ms]', open && 'rotate-90')} />
      )}
    </button>
  );
  const all = showAll && (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onAll!();
      }}
      className={variantClass('outline', compact)}
    >
      {foldActionLabel(fold, count)}
      <KeyHint show={hints} k="a" />
    </button>
  );

  return (
    <div
      data-testid="attention-fold"
      data-nav-key={fold.key}
      data-agent={fold.agentId}
      data-at={Math.max(...fold.items.map((item) => item.updatedAt))}
      data-jump={fold.items.map((item) => `${item.source}:${item.sourceId}`).join(' ')}
      data-nav-current={hints || undefined}
      data-tone={card && compact ? 'waiting' : undefined}
      className={cn('group flex min-w-0 flex-col', card && compact ? 'attention-card' : compact && 'border-b border-border', hints && 'rounded-[3px] outline-1 outline-offset-1 outline-border')}
    >
      {compact ? (
        <div className={cn('flex min-w-0 items-center gap-2', card ? 'pr-2.5' : 'pr-3')}>
          {toggle}
          {all}
        </div>
      ) : (
        // The rows' grid: the main action ends on the same right edge, the chevron in the same column.
        <div className="group/head relative grid min-w-0 grid-cols-[minmax(0,1fr)_var(--attention-main)] items-center gap-2 pr-1">
          {toggle}
          <div data-testid="attention-row-main" className="flex min-w-0 items-center justify-end">{all}</div>
        </div>
      )}
      {open && (
        <div id={detailId} data-testid="attention-fold-items" className={cn('flex min-w-0 flex-col', compact ? 'pb-1' : 'gap-0.5 pb-2 pl-[1.6rem]')}>
          {children}
        </div>
      )}
    </div>
  );
}
