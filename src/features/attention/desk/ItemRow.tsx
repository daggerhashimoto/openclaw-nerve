import { memo, useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { goToCommand } from '@/features/approvals/goToCommand';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { onceOnScreen, showsWholeLine } from '@/lib/onScreen';
import { commandFitsRow } from '../approvalCommand';
import { runItemCommand } from '../itemCommands';
import { openLabel, type ItemView } from '../itemPresentation';
import { KeyHint } from '../KeyHint';
import { SwipeRow, type SwipeConfig } from '../SwipeRow';
import { NewTag } from '../textBits';
import { findNavItem, useExpandedKey, useHints, useItemCommands, useTriage } from '../triage';
import type { AttentionItem } from '../types';
import { useItemActions, type ActionId } from '../useAttentionActions';
import type { ThreadSummary } from '../useAttentionSummaries';
import { useDeskEnv } from './deskEnv';
import { keyStateOf, rowWords } from './deskWords';
import { ActionButton, ActionError, ActionWord, BackNote } from './ItemButtons';
import { ItemDetails } from './ItemDetails';
import { DismissWord, LaterMenu, type LaterControl } from './LaterMenu';
import { idOf } from './ids';
import { RowFrame, RowKey } from './RowFrame';
import { ShowChat } from './ShowChat';
import { useItemReply } from './useItemReply';

/** `cut`: a part of the command does not show here. `whole`: all of it does. `read`: all of it was on screen. */
export type Sight = 'cut' | 'whole' | 'read';

interface ItemRowProps {
  item: AttentionItem;
  view: ItemView;
  now: number;
  onToggle: (item: AttentionItem) => void;
  /** Later and Dismiss, or Mark seen on a failure. Without it neither is offered. */
  later?: LaterControl;
  swipe?: SwipeConfig;
  summary?: ThreadSummary;
  summaryAwaited?: boolean;
  /** The operator answered this question from here: it waits no longer, and stays for the answer. */
  answered?: boolean;
  /** Inside a group, a row says how much of its command somebody can have read. */
  onSight?: (key: string, sight: Sight) => void;
}

/** Whether a line shows all of its words. */
function useWhole(text: string | undefined) {
  const ref = useRef<HTMLSpanElement>(null);
  const [whole, setWhole] = useState(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const look = () => setWhole(showsWholeLine(element));
    look();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(look);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  return { ref, whole };
}

/** Whether the line was on screen with all of its words. Only a group asks: its button stands far from its rows. */
function useLineRead(line: RefObject<HTMLElement | null>, text: string | undefined, asked: boolean): boolean {
  const [read, setRead] = useState<string>();
  useLayoutEffect(() => {
    if (!asked || !line.current || text === undefined) return;
    return onceOnScreen(line.current, () => setRead(text));
  }, [asked, line, text]);
  return asked && text !== undefined && read === text;
}

const sameLater = (a: LaterControl | undefined, b: LaterControl | undefined) =>
  a === b || Boolean(a && b && a.now === b.now && Boolean(a.dismiss) === Boolean(b.dismiss) && a.dismissLabel === b.dismissLabel);
const sameSwipe = (a: SwipeConfig | undefined, b: SwipeConfig | undefined) =>
  a === b || Boolean(a && b && a.right?.label === b.right?.label && a.left?.label === b.left?.label);

function sameRow(a: ItemRowProps, b: ItemRowProps): boolean {
  return a.item === b.item && a.now === b.now && a.onToggle === b.onToggle && a.summary === b.summary
    && a.summaryAwaited === b.summaryAwaited && a.answered === b.answered && a.onSight === b.onSight
    && a.view.note === b.view.note && a.view.reason === b.view.reason && a.view.isNew === b.view.isNew && sameLater(a.later, b.later) && sameSwipe(a.swipe, b.swipe);
}

/**
 * One thing that waits or failed, as a row of 69: who, two lines, one word and one button. It opens in
 * place to all that the decision rests on. Later, Dismiss, Mark seen and Pause stand before the word while
 * the pointer or the focus is on the row, and in the open row.
 */
export const ItemRow = memo(function ItemRow({
  item, view, now, onToggle, later, swipe, summary: given, summaryAwaited: givenAwaited = false, answered = false, onSight,
}: ItemRowProps) {
  const env = useDeskEnv();
  const { actions, onOpen, person, showChat, compact } = env;
  const noPointer = useMediaQuery('(hover: none)');
  const open = useExpandedKey(item.key, false);
  const readSummary = useTriage()?.readSummary;
  const { sessionKey } = item.detail;
  const read = open && given === undefined && sessionKey ? readSummary?.(sessionKey) : undefined;
  const summary = given ?? read?.summary;
  const awaited = givenAwaited || (given === undefined && Boolean(read?.awaited));

  const state = useItemActions(item, actions);
  const { primary, secondary, more = [] } = state.actions;
  const reply = useItemReply(item);
  const hints = useHints(item.key);
  const agent = person(item.ownerId);
  const words = rowWords(item, agent?.name, now);
  const failed = keyStateOf(item) === 'error';
  const replyMain = item.kind === 'ask' && reply.enabled;
  const source = item.open;
  // Nothing to try again: the way to its chat is all there is to do
  const openMain = failed && !primary && Boolean(source);

  // A command may be allowed from here only while every letter of it is in view
  const line = useWhole(`${words.line} ${words.warning ?? ''}`);
  const isCommand = item.kind === 'approval';
  const inSight = !isCommand || (commandFitsRow(item) && line.whole);
  const [readTo, setReadTo] = useState<string | null>(null);
  const { command } = item.detail;
  const readWhole = isCommand && readTo === command;
  const onCommandEnd = useCallback(() => setReadTo(command ?? null), [command]);
  const mayAllow = inSight || (open && readWhole);
  const lineRead = useLineRead(line.ref, command, isCommand && Boolean(onSight) && inSight);
  const sight: Sight = readWhole || lineRead ? 'read' : inSight || open ? 'whole' : 'cut';
  useLayoutEffect(() => { if (isCommand) onSight?.(item.key, sight); }, [isCommand, onSight, item.key, sight]);
  const locked = isCommand && !mayAllow ? 'Read the whole command first' : undefined;

  const toggle = () => onToggle(item);
  const openReply = () => {
    if (!open) toggle();
    reply.setOpen(!reply.open);
  };
  const markSeen = later?.dismissLabel ? later.dismiss : undefined;

  useItemCommands(item.key, (name) => {
    if (name === 'chat') {
      if (!sessionKey) return false;
      showChat(sessionKey);
      return true;
    }
    // Still out of view: the keyboard goes to the command, where the arrows scroll it
    if (name === 'primary' && open && locked) {
      goToCommand(findNavItem(document, item.key));
      return true;
    }
    return runItemCommand(name, {
      state,
      open,
      toggle,
      openSource: source ? () => onOpen(source) : undefined,
      markSeen,
      reply: { enabled: reply.enabled, openField: () => reply.setOpen(true) },
      hidePrimary: Boolean(locked),
      replyIsMain: replyMain,
      later: later ? () => later.setOpen(true) : undefined,
      dismiss: markSeen ? undefined : later?.dismiss,
      openIsMain: openMain,
    });
  });

  const openSource = source && (
    <WordButton onClick={() => onOpen(source)}>
      {openLabel(item)}
      <KeyHint show={hints} k="o" />
    </WordButton>
  );
  const button = (() => {
    if (primary && !locked) return <ActionButton state={state} action={primary} row />;
    if (primary && !open) return <Button size="row" onClick={toggle}>Open<KeyHint show={hints} k="a" /></Button>;
    if (primary) return <ActionButton state={state} action={primary} row locked={locked} />;
    if (replyMain) return <Button size="row" disabled={reply.busy} aria-expanded={reply.open} onClick={openReply}>Reply<KeyHint show={hints} k="r" /></Button>;
    if (openMain && source) return <Button size="row" onClick={() => onOpen(source)}>Open<KeyHint show={hints} k="a" /></Button>;
    return null;
  })();
  // Deny and Reject are said beside the button; what cannot be taken back in one word opens the row
  const refuses: ActionId | undefined = secondary === 'deny' || secondary === 'reject-proposal' ? secondary : undefined;
  const pause = secondary === 'pause-cron' ? secondary : undefined;
  const openWord = !refuses && !openMain && !(primary && locked && !open) && (
    <WordButton onClick={toggle}>{open ? 'Close' : 'Open'}</WordButton>
  );
  // Drawn once: two of a menu that share their state close each other
  const quietBelow = open && (compact || noPointer);
  const quiet = (
    <>
      {later && !answered && <LaterMenu control={later} />}
      {later && !answered && <DismissWord control={later} />}
      {pause && <ActionWord state={state} action={pause} />}
    </>
  );

  return (
    <RowFrame
      data-testid="attention-item"
      data-kind={item.kind}
      data-nav-key={item.key}
      data-jump={`${item.source}:${item.sourceId}`}
      data-agent={item.ownerId ?? (sessionKey ? getSessionAgentId(sessionKey) ?? undefined : undefined)}
      data-at={item.updatedAt}
      // Open and Allow once stand in the same place
      data-stands={`${item.key} ${open ? 'open' : locked ? 'look' : 'row'}`}
      data-nav-current={hints || undefined}
      mark={<RowKey person={agent} state={answered ? 'off' : keyStateOf(item)} />}
      open={open}
      onToggle={toggle}
      title={view.isNew ? <>{words.title} <NewTag /></> : words.title}
      line={words.warning ? <>{words.line} <span className="desk-row-warning">{words.warning}</span></> : words.line}
      lineRef={line.ref}
      mono={words.mono}
      detailId={idOf('row', item.key)}
      wrapHead={swipe && ((head) => <SwipeRow config={swipe}>{head}</SwipeRow>)}
      controls={(
        <>
          {!compact && !quietBelow && <span className="desk-quiet" data-testid="attention-row-quiet">{quiet}</span>}
          {!compact && refuses && <ActionWord state={state} action={refuses} />}
          {!compact && openWord}
          <span className="desk-row-main" data-testid="attention-row-main">{button}</span>
        </>
      )}
      detail={(
        <>
          <ItemDetails item={item} view={view} now={now} summary={summary} summaryAwaited={awaited} onCommandEnd={onCommandEnd} />
          <div className="desk-buttons">
            {secondary === 'request-changes' && <ActionButton state={state} action={secondary} row />}
            {compact && refuses && <ActionButton state={state} action={refuses} row />}
            {more.map((action) => <ActionButton key={action} state={state} action={action} row locked={locked} />)}
            {!replyMain && reply.enabled && (
              <Button size="row" disabled={reply.busy} aria-expanded={reply.open} onClick={() => reply.setOpen(!reply.open)}>Reply<KeyHint show={hints} k="r" /></Button>
            )}
            {!openMain && openSource}
            {quietBelow && <span className="desk-touch-words">{quiet}</span>}
            <ShowChat sessionKey={sessionKey} size="row" />
          </div>
          {state.noteOpen ? <BackNote state={state} /> : reply.open && reply.field()}
        </>
      )}
      under={(state.error || reply.panel) && (
        <div className="desk-row-under">
          {state.error && <ActionError message={state.error} />}
          {reply.panel}
        </div>
      )}
    />
  );
}, sameRow);
