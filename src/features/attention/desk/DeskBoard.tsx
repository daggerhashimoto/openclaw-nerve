import { useLayoutEffect, useRef } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import { Button } from '@/components/ui/button';
import { RuleNode } from '@/components/ui/Diamond';
import { useFreshPress } from '@/hooks/useFreshPress';
import { KeyHint } from '../KeyHint';
import { ShortcutsPanel } from '../ShortcutsPanel';
import { useTriage } from '../triage';
import { AskBox } from './AskBox';
import type { DeskBoardProps } from './boardProps';
import { ChatBeside } from './ChatBeside';
import { ChatsToday } from './ChatsToday';
import { DeskHead } from './DeskHead';
import { DoneToday } from './DoneToday';
import { useHeldRows } from './heldRows';
import { NeedsList } from './NeedsList';
import { NewReplies } from './NewReplies';
import { SentFold } from './SentFold';
import { SourceNotes } from './SourceNotes';
import { NothingWaits, NotKnownYet, SinceYouLooked, StillReading, UnderNeeds } from './UnderNeeds';
import { CronLinks, UpNext } from './UpNext';
import { Working } from './Working';

/** "2 new", at the right end of the first rule. What came in meanwhile moves nothing until it is asked for. */
export function NewPill({ arrivals, showNew }: Pick<DeskBoardProps, 'arrivals' | 'showNew'>) {
  const hints = Boolean(useTriage()?.hints);
  if (arrivals === 0) return null;
  return (
    <span className="desk-new">
      <Button size="small" className="desk-new-button" data-testid="attention-new-pill" title="Show what is new" onClick={showNew}>
        <Lamp state="operator" />{arrivals} new<KeyHint show={hints} k="n" />
      </Button>
    </span>
  );
}

/** What a screen reader hears of each action. */
export function Announcer({ children }: { children: string }) {
  return <div role="status" aria-live="polite" aria-atomic="true" data-testid="attention-announcer" className="sr-only">{children}</div>;
}

/** The two columns. Their parts are cells of one grid, so that the rules on both sides meet at any length. */
export function DeskBoard(props: DeskBoardProps) {
  const {
    active, now, rows, epoch, pointed, focused, area, chat, closeChat, answerQuestion, clear, settled, working, arrivals, showNew, replies,
    handled, today, crons, cronsKnown, cronsOff, sources, offline, lostSince, notes, head, slots, askBox, keysOpen, closeKeys, announcement, rootRef, usedPointer,
  } = props;
  const inLeft = pointed === 'left';
  const shown = useHeldRows(rows, inLeft, epoch);
  const headRef = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  useFreshPress(rootRef);

  // The chat is as high as what is in view of the page below the head, which changes as the page scrolls
  useLayoutEffect(() => {
    const root = rootRef.current;
    const top = headRef.current;
    if (!root || !top || !chat) return;
    const measure = () => root.style.setProperty('--desk-head-seen', `${Math.max(0, top.offsetHeight - root.scrollTop)}px`);
    measure();
    root.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(top);
    return () => {
      root.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, [chat, rootRef]);

  // How much of the frame a scrollbar takes: the rule between the columns stands where it would without one
  useLayoutEffect(() => {
    const within = grid.current;
    const around = frame.current;
    if (!within || !around || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => around.style.setProperty('--desk-bar', `${around.clientWidth - within.offsetWidth}px`));
    observer.observe(within);
    return () => observer.disconnect();
  }, []);

  const empty = shown.length === 0;
  return (
    <div ref={frame} className="desk-frame" data-chat={chat ? '' : undefined}>
      <div ref={rootRef} className="desk" data-chat={chat ? '' : undefined} data-testid="attention-desk" onPointerDown={usedPointer}>
        <div ref={headRef}><DeskHead {...head}><SourceNotes {...notes} /></DeskHead></div>
        <div ref={grid} className="desk-grid" {...area}>
          <section aria-labelledby="attention-needs-you" data-column="left" className="desk-left desk-row-1 relative">
            <h2 id="attention-needs-you" tabIndex={-1} className="sr-only">Needs you</h2>
            <NewPill arrivals={arrivals} showNew={showNew} />
            {(clear || settled) && (empty || settled) && <NothingWaits working={working} />}
            {!empty && <StillReading sources={sources} offline={offline} lostSince={lostSince} />}
            {empty && !clear && <NotKnownYet sources={sources} offline={offline} lostSince={lostSince} />}
            <NeedsList {...props} shown={shown} held={inLeft} still={inLeft || focused === 'left'} />
            {replies && <NewReplies now={now} {...replies} />}
            <UnderNeeds {...props} />
          </section>
          <div data-column="left" className="desk-left desk-row-2">
            <DoneToday today={today} now={now} offline={offline}>
              <ChatsToday today={today} now={now} />
              <SinceYouLooked {...props} />
              <SentFold receipts={handled} />
            </DoneToday>
          </div>
          <div data-column="left" data-testid="attention-ask-dock" className="desk-left desk-row-3"><AskBox {...askBox} /></div>
          {chat ? (
            <ChatBeside sessionKey={chat} active={active} board={slots.board} onClose={closeChat} onAnswer={answerQuestion} />
          ) : (
            <>
              <div data-column="right" className="desk-right desk-row-1">
                <RuleNode className="left-[-0.5px] top-[-0.5px]" />
                <div className="desk-right-sticky"><Working {...slots} now={now} held={pointed === 'right'} still={pointed === 'right' || focused === 'right'} fresh={epoch} /></div>
              </div>
              <div data-column="right" className="desk-right desk-row-2">
                <RuleNode className="left-[-0.5px] top-[-0.5px]" />
                <UpNext crons={crons} now={now} known={cronsKnown} />
              </div>
              <div data-column="right" className="desk-right desk-row-3">
                <RuleNode className="left-[-0.5px] top-[-0.5px]" />
                <CronLinks off={cronsOff} />
              </div>
            </>
          )}
        </div>
        <Announcer>{announcement}</Announcer>
      </div>
      <span className="desk-foot-node"><RuleNode className="left-0 top-0" /></span>
      <ShortcutsPanel open={keysOpen} onClose={closeKeys} />
    </div>
  );
}
