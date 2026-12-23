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

function Count({ state, number, words, name, title, pressed, onClick }: {
  state: PaneState;
  number: number;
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
        {number === 0 && <span className="fleet-zero">0</span>}
      </span>
    </button>
  );
}

/**
 * What waits, what failed and what works: the only counts in the app. Each one leads to what it
 * counts. In a narrow bar the words go and the numbers stay.
 */
export function FleetCounts({ fleet, only = null, onWaiting, onShowOnly }: FleetCountsProps) {
  const { waiting, failed, running } = fleet;
  return (
    <div role="group" aria-label="All agents" className="fleet-counts" data-testid="fleet-counts">
      <Count
        state={waiting > 0 ? 'operator' : 'off'}
        number={waiting}
        words={waiting > 0 ? 'waiting on you' : 'Nothing waiting on you'}
        name={waiting > 0 ? `${waiting} waiting on you` : 'Nothing waiting on you'}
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
