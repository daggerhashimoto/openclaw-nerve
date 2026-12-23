/**
 * Which day of the notes is open, which five weeks the strip shows, and the way further back than what was
 * read so far.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { NotesDay } from './dailyNotes';
import { addDays, lastWeekFor, WEEKS } from './dayStrip';
import type { Memories } from './useMemories';

/** Nothing older is asked for. */
const FIRST_DAY = '1970-01-01';

interface OpenDayOptions {
  agentId: string;
  memories: Memories;
  /** The days that hold something, the newest first. */
  days: readonly NotesDay[];
  /** The Monday of this week, and of the first one on the strip. */
  thisWeek: string;
  firstWeek: string;
  /** One day shows at a time, and the strip goes along with it. */
  single: boolean;
  /** The day in which a line is being changed. It is the open one until somebody picks another. */
  boxDay: string | null;
}

export function useOpenDay({ agentId, memories, days, thisWeek, firstWeek, single, boxDay }: OpenDayOptions) {
  const { notes, from, read } = memories;
  const [picked, setPicked] = useState<{ agentId: string; date: string; lastWeek: string } | null>(null);
  const own = picked?.agentId === agentId ? picked : null;
  const wanted = own?.date ?? boxDay;
  const open = days.find(({ date }) => date === wanted) ?? days[0] ?? null;
  const lastWeek = single ? lastWeekFor(open?.date ?? null, own?.lastWeek ?? thisWeek) : thisWeek;
  const at = open ? days.indexOf(open) : -1;
  const older = notes?.older === true && notes.daily === 'ok' && (from === null || from > FIRST_DAY);

  const latest = useRef({ days, older, from });
  useEffect(() => { latest.current = { days, older, from }; });
  const seeking = useRef(false);
  const [reaching, setReaching] = useState(false);

  /** Reads further back until there is a day with notes before `date`, or all there is. Gives that day. */
  const reachBack = useCallback(async (date: string | null, all = false): Promise<string | null> => {
    const before = () => latest.current.days.find((day) => date === null || day.date < date)?.date ?? null;
    if (seeking.current) return null;
    seeking.current = true;
    setReaching(true);
    try {
      let step = 7 * WEEKS;
      while (latest.current.older && (all || before() === null)) {
        const earlier = addDays(latest.current.from ?? firstWeek, -step);
        const next = all || earlier < FIRST_DAY ? FIRST_DAY : earlier;
        // Twice as far each time, so a long pause takes a few reads and not a hundred
        step *= 2;
        await read(next);
        // `latest` is set by an effect, which runs before this goes on
        await new Promise((resolve) => setTimeout(resolve));
        // The read failed. The line under the headline says so and offers to try again.
        if (latest.current.from !== next) break;
      }
    } finally {
      seeking.current = false;
      setReaching(false);
    }
    return before();
  }, [firstWeek, read]);

  // A line that was left open in an older day needs that day
  const missing = boxDay !== null && older && from !== null && boxDay < from ? boxDay : null;
  useEffect(() => {
    if (missing) void read(missing);
  }, [missing, read]);

  const pick = useCallback((date: string) => {
    setPicked((now) => ({ agentId, date, lastWeek: lastWeekFor(date, now?.agentId === agentId ? now.lastWeek : thisWeek) }));
  }, [agentId, thisWeek]);

  return { open, lastWeek, before: days[at + 1]?.date ?? null, after: at > 0 ? days[at - 1].date : null, older, reaching, reachBack, pick };
}
