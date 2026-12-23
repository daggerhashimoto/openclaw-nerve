import { useMemo, useState } from 'react';
import { CodeWell } from './CodeWell';
import { changesBetween, foldUnchanged, type ChangedLine, type DiffRow } from './lineChanges';

interface DiffViewProps {
  oldText: string;
  newText: string;
  filePath?: string;
}

/** A diff longer than this shows its start, and the rest when asked. */
const MOST_ROWS = 60;
/** Fewer than these left are not worth a press. */
const WORTH_HIDING = 10;

const MARK: Record<ChangedLine['kind'], string> = { same: ' ', added: '+', removed: '-' };

function Line({ kind, text }: ChangedLine) {
  return <span className="well-line" data-change={kind === 'same' ? undefined : kind}>{MARK[kind]}{text}</span>;
}

function Row({ row }: { row: DiffRow }) {
  const [open, setOpen] = useState(false);
  if (row.kind !== 'skipped') return <Line {...row} />;
  if (open) return row.lines.map((line, i) => <Line key={i} {...line} />);
  return (
    <button type="button" className="well-line well-skip" onClick={() => setOpen(true)}>
      {row.lines.length} unchanged lines
    </button>
  );
}

/** An edit as one column: what went in red, what came in green, some lines around them. */
export function DiffView({ oldText, newText, filePath }: DiffViewProps) {
  const { rows, added, removed } = useMemo(() => {
    const lines = changesBetween(oldText, newText);
    const count = (kind: ChangedLine['kind']) => lines.filter((line) => line.kind === kind).length;
    return { rows: foldUnchanged(lines), added: count('added'), removed: count('removed') };
  }, [oldText, newText]);
  const [whole, setWhole] = useState(rows.length <= MOST_ROWS + WORTH_HIDING);
  const shown = whole ? rows : rows.slice(0, MOST_ROWS);

  return (
    <CodeWell
      title={filePath}
      side={(
        <span aria-label={`${added} added, ${removed} removed`}>
          {added > 0 && <span className="text-(--code-added)">+{added}</span>}
          {added > 0 && removed > 0 && ' '}
          {removed > 0 && <span className="text-(--code-removed)">-{removed}</span>}
        </span>
      )}
      label={`Changes in ${filePath || 'a file'}`}
    >
      {shown.map((row, i) => <Row key={i} row={row} />)}
      {!whole && (
        <button type="button" className="well-line well-skip" onClick={() => setWhole(true)}>
          Show all {rows.length} lines
        </button>
      )}
    </CodeWell>
  );
}
