import { useEffect, useState } from 'react';
import { useFreshPress } from '@/hooks/useFreshPress';
import { ShortcutsPanel } from '../ShortcutsPanel';
import { AskBox } from './AskBox';
import type { DeskBoardProps } from './boardProps';
import { ChatsToday } from './ChatsToday';
import { Announcer, NewPill } from './DeskBoard';
import { DeskHead } from './DeskHead';
import { DoneToday } from './DoneToday';
import { useHeldRows } from './heldRows';
import { LaterFold } from './LaterFold';
import { NeedsList } from './NeedsList';
import { NewReplies } from './NewReplies';
import { SentFold } from './SentFold';
import { SourceNotes } from './SourceNotes';
import { NothingWaits, NotKnownYet, StillReading, SinceYouLooked, UnderNeeds } from './UnderNeeds';
import { Working } from './Working';

/** With this many things waiting, what stands under them is drawn a frame later, so that they are there at once. */
const MANY = 10;

/** Draws what is below the fold with the next frame, while many things wait above it. */
function useBelowFold(many: boolean): boolean {
  const [ready, setReady] = useState(!many);
  useEffect(() => {
    if (ready) return;
    if (!many) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- there is nothing to wait for any more
      setReady(true);
      return;
    }
    let frame: number | null = null;
    const schedule = () => {
      if (frame === null && document.visibilityState !== 'hidden') frame = requestAnimationFrame(() => setReady(true));
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      document.removeEventListener('visibilitychange', schedule);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [ready, many]);
  return ready;
}

/**
 * The Desk on a phone: one scroll in the order of the work. The date, what waits with the first thing large,
 * new replies, what runs and who is at rest, what is done, what was set aside, and the box at the foot,
 * which answers the first question or asks any agent.
 */
export function PhoneBoard(props: DeskBoardProps) {
  const {
    now, rows, epoch, clear, settled, working, arrivals, showNew, replies, parked, bringBack, handled, today, sources, offline, lostSince,
    notes, head, slots, askBox, keysOpen, closeKeys, announcement, rootRef, usedPointer,
  } = props;
  useFreshPress(rootRef);
  const shown = useHeldRows(rows, false, epoch);
  const below = useBelowFold(rows.length >= MANY);
  const empty = shown.length === 0;
  return (
    <div className="desk-frame">
      <div ref={rootRef} className="desk" data-compact="" data-testid="attention-phone" onPointerDown={usedPointer}>
        <DeskHead {...head}><SourceNotes {...notes} /></DeskHead>
        <div className="desk-phone">
          <section aria-labelledby="attention-needs-you" className="relative">
            <h2 id="attention-needs-you" tabIndex={-1} className="sr-only">Needs you</h2>
            <NewPill arrivals={arrivals} showNew={showNew} />
            {(clear || settled) && (empty || settled) && <NothingWaits working={working} />}
            {!empty && <StillReading sources={sources} offline={offline} lostSince={lostSince} />}
            {empty && !clear && <NotKnownYet sources={sources} offline={offline} lostSince={lostSince} />}
            <NeedsList {...props} shown={shown} held={false} still={false} />
            <UnderNeeds {...props} parked={[]} />
          </section>
          {replies && <NewReplies now={now} {...replies} />}
          {below && (
            <>
              <Working {...slots} now={now} held={false} still={false} fresh={epoch} />
              <DoneToday today={today} now={now} offline={offline}>
                <SentFold receipts={handled} />
                <ChatsToday today={today} now={now} />
                <SinceYouLooked {...props} />
                <LaterFold items={parked} now={now} onBringBack={bringBack} />
              </DoneToday>
            </>
          )}
        </div>
        <div data-testid="attention-ask-dock" className="desk-row-3 desk-left"><AskBox {...askBox} /></div>
        <Announcer>{announcement}</Announcer>
      </div>
      <ShortcutsPanel open={keysOpen} onClose={closeKeys} />
    </div>
  );
}
