import type { CSSProperties } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import type { FleetThing } from '@/features/attention/boardFleet';
import { usePanel } from '@/features/workspace/panel/panelContext';
import { useMinute } from '@/hooks/useMinute';
import { formatWhen } from '@/lib/timeWords';
import { RowClock } from './RowClock';

/** It stands right under its agent. The row's own padding is measured from this (agents-list.css). */
const FIRST_LEVEL = { '--row-level': 0 } as CSSProperties;

/**
 * Something that a count of the top bar counts and that has no chat in the list: a cron or a task that
 * failed or works. It looks like a chat's row, and opens where the thing is.
 */
export function ThingRow({ thing, kind, onOpen }: { thing: FleetThing; kind: 'failed' | 'working'; onOpen?: () => void }) {
  const { lost } = usePanel();
  const now = useMinute();
  const failed = kind === 'failed';
  const what = thing.open?.type === 'cron' ? 'Cron' : thing.open?.type === 'task' ? 'Task' : undefined;
  return (
    <div className="agents-row group" data-kind="chat" style={FIRST_LEVEL}>
      <button type="button" className="row-main focus-inside" data-row={thing.key} aria-disabled={onOpen ? undefined : true} title={what && `${what}: ${thing.title}`} onClick={onOpen}>
        <Lamp state={failed ? 'error' : 'live'} />
        <span className="row-title"><span className="truncate">{thing.title}</span></span>
        {failed
          ? <span className="type-small row-note text-red-text">{thing.at === undefined ? 'failed' : `failed ${formatWhen(thing.at, now)}`}</span>
          : thing.at === undefined
            ? <span className="type-small row-note text-live-text">working</span>
            : <span className="type-mono row-note text-live-text"><RowClock since={thing.at} until={lost.since} /></span>}
      </button>
    </div>
  );
}
