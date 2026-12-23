import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';

interface CollectBarProps {
  count: number;
  onClear: () => void;
  onChange: () => void;
}

/** Where the setter covers the room, places are collected first: how many there are, and the way on. */
export function CollectBar({ count, onClear, onChange }: CollectBarProps) {
  return (
    <div className="models-bar" data-settled="true">
      <div className="models-bar-line">
        <Pane state={count > 0 ? 'operator' : 'off'} />
        <span className="models-bar-words" role="status"><strong>{count === 0 ? 'Select what to change' : `${count} selected`}</strong></span>
        {count > 0 && <button type="button" className="models-text" onClick={onClear}>Clear</button>}
        <Button size="row" variant="outline" disabled={count === 0} onClick={onChange}>Change</Button>
      </div>
    </div>
  );
}
