/**
 * What an action leaves behind. While its undo window is open the item is one line in its own
 * place ("Approved 'Rotate the API keys' · Undo 5s"); once sent it moves to the Handled list at
 * the bottom of Now, with the time and how it went.
 */

import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatClock } from './briefCopy';
import { variantClass } from './actionStyles';
import { KeyHint } from './KeyHint';
import { ACTION_COPY } from './useAttentionActions';
import { entryReceipt, receiptText, type HandledReceipt, type PendingAction } from './deferredActions';

/** Whole seconds left in the window, ticking down while it is open. */
function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));
  return (
    <span data-testid="receipt-countdown" className="shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground">
      {`${left}s`}
    </span>
  );
}

/**
 * An item in its undo window, as one line in the item's place. A group's receipt ("Approved 6
 * from Linus") opens to list the titles it covers, so the longer window can be used to check.
 */
export function ReceiptLine({
  entry,
  compact,
  onUndo,
  hints = false,
  navHead = false,
  className,
}: {
  entry: PendingAction;
  compact: boolean;
  onUndo: (key: string) => void;
  /** Shows the u keycap (desktop keyboard use). */
  hints?: boolean;
  /** Undo is where focus lands when the receipt takes the place of the item it acted on. */
  navHead?: boolean;
  className?: string;
}) {
  const [listOpen, setListOpen] = useState(false);
  const sending = entry.status === 'sending';
  const members = entry.batch?.members ?? [];
  const listId = `attention-receipt-${entry.id}`;
  const words = sending && !entry.receipt && !entry.batch
    ? `${ACTION_COPY[entry.action].pending.replace(/\.\.\.$/, '')} ‘${entry.item.title}’...`
    : entryReceipt(entry);
  return (
    <div data-testid="attention-receipt" data-receipt-key={entry.key} className={cn('flex min-w-0 flex-col', compact && 'border-b border-border', className)}>
      <div
        className={cn(
          'flex min-w-0 items-center gap-x-2 text-[0.867rem]',
          compact ? 'min-h-[2.933rem] px-4' : 'min-h-7 pl-1 pr-1',
        )}
      >
        {members.length > 0 ? (
          <button
            type="button"
            data-testid="receipt-items-toggle"
            aria-expanded={listOpen}
            aria-controls={listId}
            onClick={() => setListOpen((value) => !value)}
            className={cn(
              'inline-flex min-w-0 cursor-pointer items-center gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              sending ? 'text-muted-foreground' : 'text-foreground',
              compact && 'min-h-[2.933rem]',
            )}
          >
            <span className="min-w-0 truncate">{words}</span>
            <ChevronRight size={14} aria-hidden="true" className={cn('shrink-0 text-muted-foreground transition-transform duration-[120ms]', listOpen && 'rotate-90')} />
          </button>
        ) : (
          <span className={cn('min-w-0 truncate', sending ? 'text-muted-foreground' : 'text-foreground')}>{words}</span>
        )}
        {!sending && (
          <>
            <span aria-hidden="true" className="text-muted-foreground">·</span>
            <button
              type="button"
              data-nav-head={navHead ? '' : undefined}
              onClick={() => onUndo(entry.key)}
              className={cn(variantClass('text', compact), 'shrink-0')}
            >
              Undo
              <KeyHint show={hints && !compact} k="u" />
            </button>
            <Countdown deadline={entry.deadline} />
          </>
        )}
      </div>
      {members.length > 0 && listOpen && (
        <ul
          id={listId}
          aria-label={`${members.length} items`}
          data-testid="receipt-items"
          className={cn('m-0 flex list-none flex-col p-0 pb-1 text-[0.8rem] text-muted-foreground', compact ? 'px-4 pb-2' : 'pl-1 pr-1')}
        >
          {members.map((member) => (
            <li key={member.key} className="min-w-0 truncate leading-[1.6]">{member.title}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What was handled this visit, newest first, collapsed to its count until opened. */
export function HandledList({ receipts, compact }: { receipts: HandledReceipt[]; compact: boolean }) {
  const [open, setOpen] = useState(false);
  if (receipts.length === 0) return null;
  return (
    <section aria-labelledby="attention-handled" className="flex min-w-0 flex-col gap-1">
      <div className={cn('flex items-center border-b border-border', compact ? 'min-h-[2.933rem] px-4' : 'min-h-7')}>
        <h2 id="attention-handled" className="m-0 text-[0.867rem] font-semibold text-foreground">
          <button
            type="button"
            aria-expanded={open}
            aria-controls="attention-handled-list"
            onClick={() => setOpen((value) => !value)}
            className={cn('inline-flex cursor-pointer items-center gap-1 text-foreground', compact && 'min-h-[2.933rem]')}
          >
            {'Handled this visit '}
            <span className="font-mono font-normal tabular text-muted-foreground">{`(${receipts.length})`}</span>
            <span aria-hidden="true" className={cn('inline-block font-normal text-muted-foreground transition-transform duration-[120ms]', open && 'rotate-90')}>›</span>
          </button>
        </h2>
      </div>
      {open && (
        <ul id="attention-handled-list" className={cn('m-0 flex list-none flex-col p-0', compact && 'px-4')}>
          {receipts.map((receipt) => (
            // One batch can hand back several results under one id: the item key tells them apart.
            <li key={`${receipt.id}:${receipt.key}`} data-testid="handled-receipt" className="flex min-h-7 min-w-0 items-baseline gap-x-2.5 py-0.5 text-[0.867rem]">
              <span className="shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground">{formatClock(receipt.at)}</span>
              {receipt.outcome === 'done' ? (
                <span className="min-w-0 truncate text-foreground">{receipt.text ?? receiptText(receipt.action, receipt.title)}</span>
              ) : (
                <span className="flex min-w-0 flex-col">
                  <span className="text-destructive">{`Could not ${ACTION_COPY[receipt.action].verb} ‘${receipt.title}’`}</span>
                  {receipt.error && <span className="font-mono text-[0.8rem] text-muted-foreground">{receipt.error.replace(/^Could not [^:]+: /, '')}</span>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * An action waiting in its window where the item stays in place (Today's rows): the done word,
 * Undo and the seconds left, in place of the button.
 */
export function InlineUndo({ entry, compact, onUndo }: { entry: PendingAction; compact: boolean; onUndo: (key: string) => void }) {
  return (
    <span data-testid="inline-undo" className="relative z-10 inline-flex shrink-0 items-center gap-x-2 text-[0.867rem]">
      <span className="text-foreground">{ACTION_COPY[entry.action].done}</span>
      {entry.status === 'waiting' && (
        <>
          <button type="button" onClick={(event) => { event.stopPropagation(); onUndo(entry.key); }} className={variantClass('text', compact)}>
            Undo
          </button>
          <Countdown deadline={entry.deadline} />
        </>
      )}
    </span>
  );
}
