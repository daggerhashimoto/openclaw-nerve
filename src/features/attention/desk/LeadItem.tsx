import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu';
import { TimeLeft } from '@/components/ui/TimeLeft';
import { WordButton } from '@/components/ui/WordButton';
import { goToCommand } from '@/features/approvals/goToCommand';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import type { PaneState } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import { runItemCommand } from '../itemCommands';
import { decidingLine, type ItemView } from '../itemPresentation';
import { KeyHint } from '../KeyHint';
import { NewTag } from '../textBits';
import { focusNavItem, useHints, useItemCommands } from '../triage';
import type { AttentionItem } from '../types';
import { useItemActions } from '../useAttentionActions';
import type { ThreadSummary } from '../useAttentionSummaries';
import { useDeskEnv, type DeskPerson } from './deskEnv';
import { failureLine, keyStateOf, largeType, leadHead, leadTitle } from './deskWords';
import { ActionButton, ActionError, ActionWord, BackNote } from './ItemButtons';
import { ItemDetails } from './ItemDetails';
import { DismissWord, LaterMenu, type LaterControl } from './LaterMenu';
import { RowKey } from './RowFrame';
import { ShowChat } from './ShowChat';
import { useItemReply } from './useItemReply';

interface LeadHeadProps {
  person: DeskPerson | undefined;
  state: PaneState;
  who: ReactNode;
  where?: string;
  /** What stands at the right end: the time left, "1 of 3". */
  end?: ReactNode;
}

/** Who asks and in which chat, above the large line. */
export function LeadHead({ person, state, who, where, end }: LeadHeadProps) {
  return (
    <div className="desk-lead-head">
      <RowKey person={person} state={state} />
      <p className="truncate"><span className="type-card">{who}</span>{where && <> <span className="type-small">{where}</span></>}</p>
      {end && <span className="desk-lead-end">{end}</span>}
    </div>
  );
}

const LOCKED = 'Scroll to the end of the command first';

interface LeadItemProps {
  item: AttentionItem;
  view: ItemView;
  now: number;
  later?: LaterControl;
  summary?: ThreadSummary;
  summaryAwaited?: boolean;
  /** Phones, while more waits: what the decision rests on is behind Details, and one line stands for it. */
  folded?: boolean;
}

/**
 * The first thing that waits, large: who, one large line, what one needs to know, and the one blue button
 * of the page. It has a form for everything but a question to pick from, which is {@link LeadQuestion}.
 */
export const LeadItem = memo(function LeadItem({ item, view, now, later, summary, summaryAwaited, folded = false }: LeadItemProps) {
  const { actions, onOpen, person, showChat } = useDeskEnv();
  const state = useItemActions(item, actions);
  const { primary, secondary, more = [] } = state.actions;
  const reply = useItemReply(item);
  const hints = useHints(item.key);
  const agent = person(item.ownerId);
  const failed = keyStateOf(item) === 'error';
  const { sessionKey } = item.detail;
  const source = item.open;
  // Its answer is written right here, so the field is always there
  const asks = item.kind === 'ask' && reply.enabled;
  const openMain = !primary && !asks && Boolean(source);
  const title = leadTitle(item, agent?.name, now);
  const head = leadHead(item, agent?.name);

  // A command is never folded: it has to be read before it is allowed
  const [unfolded, setUnfolded] = useState(false);
  const canFold = folded && item.kind !== 'approval';
  const line = canFold && !unfolded ? (failed ? failureLine(item, now) : asks ? undefined : decidingLine(item)) : undefined;

  const { command } = item.detail;
  const [seen, setSeen] = useState<string | null>(null);
  const onCommandEnd = useCallback(() => setSeen(command ?? null), [command]);
  const locked = item.kind === 'approval' && seen !== command ? LOCKED : undefined;

  const [focusField, setFocusField] = useState(0);
  useEffect(() => {
    if (focusField) document.querySelector<HTMLElement>('.desk-lead [data-reply-field]')?.focus();
  }, [focusField]);

  useItemCommands(item.key, (name) => {
    if (name === 'chat') {
      if (!sessionKey) return false;
      showChat(sessionKey);
      return true;
    }
    if (asks && (name === 'reply' || name === 'primary')) {
      setFocusField((n) => n + 1);
      return true;
    }
    // Still out of view: the keyboard goes to the command, where the arrows scroll it
    if (name === 'primary' && locked) {
      goToCommand(document.querySelector('.desk-lead'));
      return true;
    }
    return runItemCommand(name, {
      state,
      open: true,
      openSource: source ? () => onOpen(source) : undefined,
      markSeen: later?.dismissLabel ? later.dismiss : undefined,
      reply: { enabled: reply.enabled, openField: () => reply.setOpen(true) },
      later: later ? () => later.setOpen(true) : undefined,
      dismiss: later?.dismissLabel ? undefined : later?.dismiss,
      openIsMain: openMain,
    });
  });

  // A chat's own way in is Show the chat; Open is for what has a page elsewhere
  const openButton = source && source.type !== 'session' && (
    <Button onClick={() => onOpen(source)}>Open<KeyHint show={hints} k="o" /></Button>
  );
  const allowsAlways = more.includes('allow-always');

  return (
    <section
      aria-label={title}
      data-testid="attention-lead"
      data-kind={item.kind}
      data-nav-key={item.key}
      data-nav-head=""
      data-agent={item.ownerId ?? (sessionKey ? getSessionAgentId(sessionKey) ?? undefined : undefined)}
      data-at={item.updatedAt}
      data-jump={`${item.source}:${item.sourceId}`}
      data-stands={`lead ${item.key}`}
      tabIndex={-1}
      className="desk-lead"
    >
      <LeadHead
        person={agent}
        state={keyStateOf(item)}
        who={head.who}
        where={head.where}
        end={item.kind === 'approval' && item.detail.expiresAt !== undefined
          ? <TimeLeft until={item.detail.expiresAt} />
          : item.kind === 'ask'
            ? <><span className="type-small">{view.reason}</span>{view.isNew && <NewTag />}</>
            : view.isNew && <NewTag />}
      />
      <h2 className={cn('desk-lead-title', largeType(title))}>{title}</h2>
      {line && <p data-testid="attention-lead-line" className="desk-lead-message">{line}</p>}
      {(!canFold || unfolded) && <ItemDetails item={item} view={view} now={now} summary={summary} summaryAwaited={summaryAwaited} onCommandEnd={onCommandEnd} large />}
      {canFold && <p className="type-small desk-lead-note"><WordButton aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>{unfolded ? 'Hide details' : 'Details'}</WordButton></p>}
      {locked && <p className="type-small desk-lead-note">{LOCKED}.</p>}
      {asks && <div className="desk-lead-field">{reply.field({ main: true, stays: true, focus: false })}</div>}
      <div className="desk-lead-buttons">
        {primary && (
          <span className="desk-split">
            <ActionButton state={state} action={primary} main locked={locked} />
            {allowsAlways && (
              <Menu>
                <MenuTrigger disabled={state.locked || Boolean(locked)}>
                  <Button variant="main" className="desk-split-more" aria-label="More ways to allow it"><ChevronDown aria-hidden="true" /></Button>
                </MenuTrigger>
                <MenuContent align="end"><MenuItem onSelect={() => state.begin('allow-always')}>Always allow</MenuItem></MenuContent>
              </Menu>
            )}
          </span>
        )}
        {secondary && secondary !== 'pause-cron' && <ActionButton state={state} action={secondary} />}
        {openMain && source && <Button variant="main" onClick={() => onOpen(source)}>Open<KeyHint show={hints} k="a" /></Button>}
        {!openMain && openButton}
        {failed && later?.dismiss && (
          <Button aria-label={later.dismissAriaLabel} onClick={later.dismiss}>{later.dismissLabel ?? 'Mark seen'}<KeyHint show={hints} k="e" /></Button>
        )}
        {asks && later?.dismiss && <Button onClick={later.dismiss}>Dismiss<KeyHint show={hints} k="e" /></Button>}
        <span className="desk-quiet">
          {later && <LaterMenu control={later} align="start" />}
          {later && !failed && !asks && <DismissWord control={later} />}
          {secondary === 'pause-cron' && <ActionWord state={state} action={secondary} />}
          {!asks && reply.enabled && (
            <button
              type="button"
              className="word reach"
              disabled={reply.busy}
              aria-expanded={reply.open}
              onClick={() => {
                reply.setOpen(!reply.open);
                if (reply.open) focusNavItem(document, item.key);
              }}
            >
              Reply<KeyHint show={hints} k="r" />
            </button>
          )}
        </span>
        <ShowChat sessionKey={sessionKey} />
      </div>
      {state.noteOpen ? <BackNote state={state} /> : !asks && reply.open && reply.field()}
      {state.error && <ActionError message={state.error} />}
      {reply.panel}
    </section>
  );
});
