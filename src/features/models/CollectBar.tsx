import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';

interface CollectBarProps {
  count: number;
  onClear: () => void;
  onChange: () => void;
}

/** Where the setter covers the room, places are collected first: how many there are, and the way on. */
export function CollectBar({ count, onClear, onChange }: CollectBarProps) {
  return (
    <div className="models-bar surface-plate">
      <div className="models-bar-line">
        <span className="models-bar-words type-text text-heading" role="status">{count === 0 ? 'Select what to change' : `${count} selected`}</span>
        {count > 0 && <WordButton onClick={onClear}>Clear</WordButton>}
        <Button variant="main" disabled={count === 0} onClick={onChange}>Change</Button>
      </div>
    </div>
  );
}
