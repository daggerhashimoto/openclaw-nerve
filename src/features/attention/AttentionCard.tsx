/**
 * The Start here plate (the one warm surface on the board, for the top decision) and the parts
 * an item shows when it opens in full: what happened in its thread, and the evidence its own
 * data carries.
 */

import { memo, useId, useState, useLayoutEffect, useRef } from 'react';
import { Pane } from '@/components/ui/Pane';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { nameHueStyle } from '@/lib/agentColors';
import { cn } from '@/lib/utils';
import { formatClock, kindWord, reasonNamesKind } from './briefCopy';
import { freshnessNote, openLabel, paneFor, type ItemView } from './itemPresentation';
import { Clocked, DotRow, NewTag, SummaryShimmer } from './textBits';
import { ActionButton, ActionError, ChangesNote, StopConfirm } from './AttentionActions';
import { PRIMARY_BUTTON, TEXT_BUTTON, variantClass } from './actionStyles';
import type { ReplyConfig } from './AttentionReply';
import { useItemReply } from './useItemReply';
import { useItemActions, type AttentionActionsConfig } from './useAttentionActions';
import { runItemCommand } from './itemCommands';
import { useHints, useItemCommands } from './triage';
import { KeyHint } from './KeyHint';
import { LaterMenu, type LaterControl } from './LaterMenu';
import type { AttentionItem, OpenTarget } from './types';
import type { ThreadSummary } from './useAttentionSummaries';

/** Long unbroken tokens (ids, paths) wrap instead of pushing the plate wider than the screen. */
const WRAP = '[overflow-wrap:anywhere]';
/** Evidence longer than this is clamped to a few lines with Show all in place, never cut. */
const CLAMP_CHARS = 420;

/**
 * Text shown whole, or clamped to six lines with an in-place Show all when it is long. `chars`
 * is how much fits in six lines where it sits: the rail holds far fewer than the work column.
 */
export function ClampedText({
  text,
  className,
  chars = CLAMP_CHARS,
  measure = false,
  compact = false,
}: {
  text: string;
  className?: string;
  chars?: number;
  /** Always clamp to six lines and offer Show all only when the text overflows them (the rail). */
  measure?: boolean;
  /** Phone layout: enforces 44px minimum touch target on Show all. */
  compact?: boolean;
}) {
  const [all, setAll] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState<boolean | null>(null);
  const byLength = text.length > chars || text.split('\n').length > 6;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!measure || all || !el) return;
    const check = () => {
      // Without layout (no height) the length stands in.
      setOverflows(el.clientHeight ? el.scrollHeight > el.clientHeight + 1 : null);
    };
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, all, text]);
  const long = measure ? overflows ?? byLength : byLength;
  const clamped = measure ? !all : long && !all;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p ref={ref} className={cn('m-0 whitespace-pre-wrap', clamped && 'line-clamp-6', className)}>{text}</p>
      {long && (
        <button
          type="button"
          aria-expanded={all}
          onClick={(event) => {
            event.stopPropagation();
            setAll((value) => !value);
          }}
          className={cn(TEXT_BUTTON, 'inline-flex items-center text-[0.8rem] max-sm:min-h-[44px] max-sm:min-w-[44px]', compact && 'min-h-[2.933rem] min-w-[2.933rem]')}
        >
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

/** "Run finished at 06:52", in words that never claim the work was checked. */
function runLine(item: AttentionItem): string | null {
  const { runStatus, runEndedAt } = item.detail;
  if (!runStatus || item.kind === 'task-failed') return null;
  const at = runEndedAt !== undefined ? ` at ${formatClock(runEndedAt)}` : '';
  switch (runStatus) {
    case 'done':
      return `Run finished${at}`;
    case 'error':
      return `Run failed${at}`;
    case 'aborted':
      return `Run aborted${at}`;
    case 'running':
      return 'Run still running';
  }
}

/**
 * What happened in the item's thread, from the summaries endpoint, in full. While it is awaited
 * (asked for, with no text yet) its lines shimmer where the text will land; nothing shows on an
 * error or an empty thread. A summary being refreshed keeps its old text.
 */
export function WhatHappened({ summary, awaiting = false }: { summary?: ThreadSummary; awaiting?: boolean }) {
  if (summary?.text) {
    return <p className="m-0 max-w-[72ch] animate-fade-in text-[1rem] leading-relaxed text-foreground">{summary.text}</p>;
  }
  if (!(summary ? summary.status === 'pending' : awaiting)) return null;
  return (
    <div data-testid="what-happened-shimmer" className="max-w-[72ch] text-[1rem] leading-relaxed" aria-busy="true">
      <span className="sr-only">Summarizing...</span>
      <SummaryShimmer widths={['100%', '94%', '58%']} />
    </div>
  );
}

/** An exec approval's full command, where it would run, which session asks, and the gateway's warning. */
export function CommandBlock({ item }: { item: AttentionItem }) {
  const { command, cwd, host, warning, sessionName } = item.detail;
  if (!command) return null;
  const where = [cwd ? `in ${cwd}` : '', host ? `on ${host}` : '', sessionName ? `from ${sessionName}` : ''].filter(Boolean).join(' ');
  return (
    <div className={cn('flex min-w-0 flex-col gap-1', WRAP)}>
      <pre className="m-0 whitespace-pre-wrap rounded-[3px] bg-background px-2.5 py-2 font-mono text-[0.8rem] leading-relaxed text-foreground">{command}</pre>
      {where && <p className="m-0 font-mono text-[0.8rem] text-muted-foreground">{where}</p>}
      {warning && <p className="m-0 text-[0.8rem] text-foreground">{warning}</p>}
    </div>
  );
}

/**
 * The item's own evidence, whole: an update proposal's changes, what the decision rests on (a
 * proposal's description, a review's result), pull request links in its result and notes, the
 * run line and its run session. Long text is clamped with Show all, never cut. Nothing at all
 * when it carries none.
 */
export function Evidence({
  item,
  compact,
  onOpen,
}: {
  item: AttentionItem;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
}) {
  const { detail } = item;
  const run = runLine(item);
  const sessionKey = item.kind !== 'approval' && item.open?.type !== 'session' ? detail.sessionKey : undefined;
  const links = detail.links ?? [];
  const linkClass = cn(TEXT_BUTTON, compact && 'inline-flex min-h-[2.933rem] items-center');
  const text = detail.evidence ?? detail.result?.trim();
  const changes = detail.changes ?? [];
  if (!text && changes.length === 0 && links.length === 0 && !run && !sessionKey) return null;
  return (
    <div data-testid="attention-evidence" className={cn('decision-evidence flex min-w-0 flex-col gap-1.5', WRAP)}>
      {changes.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[0.867rem] text-foreground">
          {changes.map((change) => <li key={change}>{change}</li>)}
        </ul>
      )}
      {text && (
        <ClampedText text={text} compact={compact} className="max-w-[72ch] text-[1rem] leading-relaxed text-foreground" />
      )}
      {(links.length > 0 || run || sessionKey) && (
        <div className="evidence-links flex flex-wrap items-center gap-x-4 gap-y-1">
          {run && <span className="font-mono text-[0.8rem] tabular text-muted-foreground"><Clocked text={run} /></span>}
          {links.map((link) => (
            <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer" className={linkClass}>
              {link.label}
            </a>
          ))}
          {sessionKey && (
            <button type="button" onClick={() => onOpen({ type: 'session', key: sessionKey })} className={linkClass}>
              Run session
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The one line under a failure or proposal title that its source knows. */
export function ItemDetail({ item, full }: { item: AttentionItem; full?: boolean }) {
  const { detail } = item;
  if (detail.error && item.kind !== 'cron-recovered') {
    return (
      // Collapsed, the red pane already says failed; the one-line error stays quiet so a list of failures is not a wall of red.
      <p className={cn('m-0 font-mono text-[0.8rem]', full ? 'whitespace-pre-wrap break-words text-destructive' : 'truncate text-muted-foreground')}>
        {detail.error}
      </p>
    );
  }
  if (item.kind === 'cron-recovered' && detail.error && full) {
    return <p className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8rem] text-muted-foreground">{detail.error}</p>;
  }
  return null;
}

interface StartHereProps {
  obsidian?: boolean;
  item: AttentionItem;
  view: ItemView;
  compact: boolean;
  onOpen: (target: OpenTarget) => void;
  /** Turns on the decision and its second action. Without it the warm button opens the source. */
  actions?: AttentionActionsConfig;
  /** Turns on Reply when the item has a session. */
  replies?: ReplyConfig;
  summary?: ThreadSummary;
  /** Its summary was asked for and has no text yet: its lines shimmer. */
  summaryAwaited?: boolean;
  /** Later: muted text beside the decision's other actions. */
  later?: LaterControl;
  /**
   * Phones, with more than one thing waiting: what the decision rests on folds behind Details,
   * so the rest of the board stays in sight under it. An approval's command never folds.
   */
  folded?: boolean;
}

/** The question the lead decision asks, in the operator's words, when its actions answer it. */
function leadAsk(item: AttentionItem, primary: string | null): string | null {
  if (!primary) return null;
  switch (item.kind) {
    case 'approval':
      return 'Allow this command?';
    case 'review':
      return 'Approve it, or ask for changes?';
    case 'proposal':
      return 'Approve this proposal?';
    default:
      return null;
  }
}

/** The lead's headline: the question itself for an agent's question, who waits for an approval. */
function leadHeadline(item: AttentionItem, view: ItemView): string {
  if (item.kind === 'ask') return item.detail.ask ?? item.title;
  if (item.kind === 'approval') return `${view.ownerName ?? 'An agent'} is waiting to run a command`;
  return item.title;
}

/** Whether the lead has anything to fold behind Details: evidence, the error, the thread's story. */
function hasLeadDetail(item: AttentionItem, summary: ThreadSummary | undefined, awaiting: boolean): boolean {
  const { detail } = item;
  return Boolean(
    (detail.error && item.kind !== 'cron-recovered')
      || detail.evidence
      || detail.result?.trim()
      || (detail.changes?.length ?? 0) > 0
      || (detail.links?.length ?? 0) > 0
      || runLine(item)
      || summary?.text
      || (summary ? summary.status === 'pending' : awaiting),
  );
}

/**
 * The top decision on a warm plate: the title with its agent, what happened in full, the
 * evidence, and one warm button. The decision is the warm button; Reject, Reply and Open are
 * text beside it, so the screen has exactly one filled control.
 */
export const StartHerePlate = memo(function StartHerePlate({ obsidian, item, view, compact, onOpen, actions, replies, summary, summaryAwaited = false, later, folded = false }: StartHereProps) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const state = useItemActions(item, actions);
  const { primary, secondary, more = [] } = state.actions;
  const reply = useItemReply(item, view, replies, onOpen);
  const hints = useHints(item.key) && !compact;
  // An agent's question is answered by replying: Reply is the warm decision.
  const replyMain = item.kind === 'ask' && reply.enabled;
  const replyButton = reply.button(compact, hints, replyMain ? 'primary' : 'text');
  const open = item.open;
  const stale = freshnessNote(item);
  const pane = paneFor(item.kind);
  const confirmingStop = primary === 'stop' && state.confirming;
  const openMain = pane.state === 'error' && !primary && !replyMain && Boolean(open);

  useItemCommands(item.key, (command) => runItemCommand(command, {
    state,
    open: true,
    openSource: open ? () => onOpen(open) : undefined,
    reply,
    replyIsMain: replyMain,
    later: later ? () => {
      if (obsidian) setToolsOpen(true);
      later.setOpen(true);
    } : undefined,
    dismiss: later?.dismiss,
    openIsMain: openMain,
  }));

  const openButton = open && (
    <button
      type="button"
      onClick={() => onOpen(open)}
      className={primary || replyMain ? variantClass('text', compact) : cn(PRIMARY_BUTTON, compact ? 'min-h-[2.933rem] w-full' : 'min-h-8')}
    >
      {openLabel(item)}
      <KeyHint show={hints} k={openMain ? 'a' : 'o'} />
    </button>
  );

  // Keep both sides of a decision visible. Disclose only the supporting tools,
  // inline, so opening Later, a reply or a note never nests floating menus.
  const hasTools = (replyButton && !replyMain) || ((primary || replyMain) && openButton) || later;
  const decision = obsidian && !confirmingStop && (
    <div className="decision-controls">
      {primary ? (
        <ActionButton state={state} action={primary} variant="primary" compact={compact} />
      ) : replyMain ? replyButton : openButton}
      {secondary && <ActionButton state={state} action={secondary} variant="text" compact={compact} />}
      {more.map((action) => <ActionButton key={action} state={state} action={action} variant="text" compact={compact} />)}
      {hasTools && (
        <>
          <button
            type="button"
            className="decision-toggle"
            aria-expanded={toolsOpen}
            aria-controls={toolsId}
            onClick={() => setToolsOpen(value => !value)}
          >
            {toolsOpen ? 'Fewer actions' : 'More actions'}
          </button>
          <div id={toolsId} className="decision-tools" hidden={!toolsOpen}>
            {!replyMain && replyButton}
            {(primary || replyMain) && openButton}
            {later && <LaterMenu control={later} compact={compact} hint={hints} align="left" />}
          </div>
        </>
      )}
    </div>
  );

  if (compact) {
    // Phones: the decision as a lead card. Who and when on one line, the headline in the serif,
    // what it rests on (folded behind Details while more waits), then the question and its two
    // answers side by side at full thumb height; Reply, Open and Later are text under them.
    // A busy phone Desk can fold metadata, but never ask for a blind review.
    const reviewText = obsidian && item.kind === 'review'
      ? item.detail.evidence?.trim() || item.detail.result?.trim()
      : undefined;
    const ask = reviewText ? null : leadAsk(item, primary);
    const hasDetail = hasLeadDetail(item, summary, summaryAwaited);
    const showDetail = hasDetail && (!folded || detailsOpen);
    const detailId = `attention-lead-${item.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    // The meta wraps between its parts, never inside one, so a pull request number is always whole.
    const metaParts = [
      reasonNamesKind(item) ? '' : kindWord(item),
      ...view.reason.split(' · '),
      item.detail.chatName,
      stale,
    ].filter((part): part is string => Boolean(part));
    const answerClass = 'min-h-[2.933rem] w-full text-[1rem]';
    return (
      <section
        aria-label="Start here"
        data-testid="attention-lead"
        data-nav-key={item.key}
        data-agent={item.ownerId ?? (item.detail.sessionKey ? getSessionAgentId(item.detail.sessionKey) ?? undefined : undefined)}
        data-at={item.updatedAt}
        data-jump={`${item.source}:${item.sourceId}`}
        data-nav-head=""
        tabIndex={-1}
        className={cn('plate plate-operator flex min-w-0 flex-col gap-2 px-3.5 pb-3.5 pt-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', WRAP)}
      >
        <div className="lead-byline flex min-w-0 items-center gap-2">
          <Pane state={pane.state} label={pane.label} className="shrink-0" />
          {view.ownerName && (
            <span className={cn('shrink-0 font-display text-[1rem] font-semibold', view.hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(view.hue)}>
              {view.ownerName}
            </span>
          )}
          <DotRow
            className="lead-meta min-w-0 flex-1 text-[0.867rem] text-muted-foreground"
            items={[
              ...metaParts.map((part, index) => ({ key: `${index}`, node: <span><Clocked text={part} /></span> })),
              ...(item.detail.measure
                ? [{ key: 'measure', node: <span className="font-mono tabular text-foreground">{item.detail.measure}</span> }]
                : []),
            ]}
          />
          {view.isNew && <NewTag />}
          {folded && hasDetail && (
            <button
              type="button"
              aria-expanded={detailsOpen}
              aria-controls={detailId}
              onClick={() => setDetailsOpen((value) => !value)}
              className={cn(TEXT_BUTTON, 'inline-flex min-h-[2.933rem] min-w-[2.933rem] shrink-0 items-center justify-center text-[0.867rem]')}
            >
              {detailsOpen ? 'Hide details' : 'Details'}
            </button>
          )}
        </div>
        <h3 className="m-0 text-[1rem] font-semibold leading-snug text-foreground [text-wrap:balance]">
          {leadHeadline(item, view)}
        </h3>
        {reviewText && !showDetail && (
          <ClampedText text={reviewText} compact measure className="text-[1rem] leading-relaxed text-foreground" />
        )}
        {showDetail && (
          <div id={detailId} className="flex min-w-0 flex-col gap-2">
            <ItemDetail item={item} full />
            <Evidence item={item} compact={compact} onOpen={onOpen} />
            <WhatHappened summary={summary} awaiting={summaryAwaited} />
          </div>
        )}

        <div className="attention-lead-ask mt-1 flex flex-col gap-2.5 pt-3">
          {ask && <p className="m-0 text-[1rem] leading-snug text-foreground">{ask}</p>}
          {item.kind === 'approval' && <CommandBlock item={item} />}
          {decision || (confirmingStop ? (
            <StopConfirm state={state} compact={compact} />
          ) : (
            <div className="flex min-w-0 gap-2">
              {primary ? (
                <ActionButton state={state} action={primary} variant="primary" compact={compact} className={answerClass} />
              ) : replyMain ? (
                replyButton
              ) : (
                openButton
              )}
            </div>
          ))}
          {!obsidian && (secondary || more.length > 0 || (replyButton && !replyMain) || ((primary || replyMain) && openButton) || later) && (
            <div className="-my-1 flex flex-wrap items-center gap-x-3">
              {secondary && <ActionButton state={state} action={secondary} variant="text" compact={compact} />}
              {more.map((action) => <ActionButton key={action} state={state} action={action} variant="text" compact={compact} />)}
              {!replyMain && replyButton}
              {(primary || replyMain) && openButton}
              {later && <LaterMenu control={later} compact={compact} hint={hints} align="left" />}
            </div>
          )}
          {state.noteOpen ? (
            <ChangesNote state={state} submitVariant="outline" compact={compact} />
          ) : reply.fieldOpen ? (
            reply.field(compact)
          ) : null}
          {state.error && <ActionError message={state.error} />}
          {reply.panel(compact)}
        </div>
      </section>
    );
  }

  const title = (
    <h3 className={cn('m-0 min-w-0 flex-1 text-[1rem] font-semibold leading-snug text-foreground', item.kind === 'approval' && 'font-mono')}>
      {/* An agent's question is the decision itself; its name is beside it. */}
      {item.kind === 'ask' ? item.detail.ask : item.title}
    </h3>
  );
  const meta = (
    <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-[0.8rem] text-muted-foreground">
      {!reasonNamesKind(item) && (
        <>
          <span>{kindWord(item)}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <Clocked text={view.reason} />
      {item.detail.chatName && <span>· {item.detail.chatName}</span>}
      {item.detail.measure && <span className="whitespace-nowrap font-mono tabular text-foreground">· {item.detail.measure}</span>}
      {stale && <span className="text-foreground">· {stale}</span>}
      {view.isNew && <NewTag />}
    </p>
  );
  const story = <WhatHappened summary={summary} awaiting={summaryAwaited} />;
  const showContext = obsidian && item.kind === 'review' && (item.detail.result || item.detail.evidence)
    && (summary ? summary.text || summary.status === 'pending' : summaryAwaited);

  return (
    <section
      aria-label="Start here"
      data-nav-key={item.key}
      data-agent={item.ownerId ?? (item.detail.sessionKey ? getSessionAgentId(item.detail.sessionKey) ?? undefined : undefined)}
      data-at={item.updatedAt}
      data-jump={`${item.source}:${item.sourceId}`}
      data-nav-head=""
      tabIndex={-1}
      className={cn(
        'plate plate-operator flex min-w-0 flex-col gap-2.5 px-4 py-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        WRAP,
      )}
    >
      <div className="decision-heading flex min-w-0 items-start gap-3">
        <Pane state={pane.state} label={pane.label} className="mt-[0.3rem] shrink-0" />
        {!obsidian && title}
        {view.ownerName && (
          <span
            className={cn('shrink-0 font-display font-semibold', view.hue ? 'name-hued' : 'text-foreground')}
            style={nameHueStyle(view.hue)}
          >
            {view.ownerName}
          </span>
        )}
        {obsidian && meta}
      </div>
      {obsidian ? title : meta}

      {item.kind === 'approval' && <CommandBlock item={item} />}
      <ItemDetail item={item} full />
      {/* What the decision rests on comes first; the thread's story follows. */}
      <Evidence item={item} compact={compact} onOpen={onOpen} />
      {showContext ? (
        <details className="decision-context">
          <summary>Thread summary</summary>
          {story}
        </details>
      ) : story}

      <div className="mt-0.5 flex flex-col gap-2">
        {/* The decision stays in sight while a note or reply is written under it. */}
        {decision || (confirmingStop ? (
          <StopConfirm state={state} compact={compact} />
        ) : (
          <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-2', compact && 'flex-col items-stretch')}>
            {primary ? <ActionButton state={state} action={primary} variant="primary" compact={compact} /> : replyMain ? replyButton : openButton}
            {(secondary || more.length > 0 || (replyButton && !replyMain) || ((primary || replyMain) && openButton) || later) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                {secondary && <ActionButton state={state} action={secondary} variant="text" compact={compact} />}
                {more.map((action) => <ActionButton key={action} state={state} action={action} variant="text" compact={compact} />)}
                {!replyMain && replyButton}
                {(primary || replyMain) && openButton}
                {later && <LaterMenu control={later} compact={compact} hint={hints} align="left" />}
              </div>
            )}
          </div>
        ))}
        {state.noteOpen ? (
          <ChangesNote state={state} submitVariant="outline" compact={compact} />
        ) : reply.fieldOpen ? (
          reply.field(compact)
        ) : null}
        {state.error && <ActionError message={state.error} />}
        {reply.panel(compact)}
      </div>
    </section>
  );
});
