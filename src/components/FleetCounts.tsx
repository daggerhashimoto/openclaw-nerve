import { Lamp } from '@/components/ui/Lamp';
import type { FleetCounts as Counts, PaneState } from '@/lib/paneState';

type CountKind = 'failed' | 'working';

interface FleetCountsProps {
  fleet: Counts;
  /** The list of agents shows only these at the moment. */
  only?: CountKind | null;
  onWaiting: () => void;
  onShowOnly: (kind: CountKind) => void;
}

/** What stands in the place of "Nothing waiting on you" while nobody can say so. */
const NOT_KNOWN = { loading: 'Checking what waits', failed: 'Not known what waits' };

function Count({ state, number, words, name, title, pressed, known = true, onClick }: {
  state: PaneState;
  number: number;
  /** A zero is a zero, and not only what is known so far. */
  known?: boolean;
  words: string;
  name: string;
  title: string;
  pressed?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="fleet-count reach"
      data-state={state}
      aria-label={name}
      aria-pressed={pressed}
      title={title}
      onClick={onClick}
    >
      <Lamp state={state} />
      <span className="fleet-text">
        {number > 0 && number}
        <span className="fleet-words">{number > 0 && ' '}{words}</span>
        {number === 0 && <span className="fleet-zero">{known ? '0' : '?'}</span>}
      </span>
    </button>
  );
}

/**
 * What waits, what failed and what works: the only counts in the app. Each one leads to what it
 * counts. In a narrow bar the words go and the numbers stay.
 */
export function FleetCounts({ fleet, only = null, onWaiting, onShowOnly }: FleetCountsProps) {
  const { waiting, failed, running, known } = fleet;
  const none = known ? NOT_KNOWN[known] : 'Nothing waiting on you';
  return (
    <div role="group" aria-label="All agents" className="fleet-counts" data-testid="fleet-counts">
      <Count
        state={waiting > 0 ? 'operator' : 'off'}
        number={waiting}
        known={known === undefined}
        words={waiting > 0 ? 'waiting on you' : none}
        name={waiting > 0 ? `${waiting} waiting on you` : none}
        title="Open the Desk"
        onClick={onWaiting}
      />
      {failed > 0 && (
        <Count
          state="error"
          number={failed}
          words="failed"
          name={`${failed} failed`}
          title={only === 'failed' ? 'Show every agent' : 'Show what failed'}
          pressed={only === 'failed'}
          onClick={() => onShowOnly('failed')}
        />
      )}
      {running > 0 && (
        <Count
          state="live"
          number={running}
          words="working"
          name={`${running} working`}
          title={only === 'working' ? 'Show every agent' : 'Show who works'}
          pressed={only === 'working'}
          onClick={() => onShowOnly('working')}
        />
      )}
    </div>
  );
}
