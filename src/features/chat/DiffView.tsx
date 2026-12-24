import { useMemo, useState, type ReactNode } from 'react';
import { CodeWell } from './CodeWell';
import { changesBetween, foldUnchanged, type ChangedLine, type DiffRow } from './lineChanges';
import type { PatchPlace } from './patch';

/** A diff longer than this shows its start, and the rest when asked. */
const MOST_ROWS = 60;
/** Fewer than these left are not worth a press. */
const WORTH_HIDING = 10;

const MARK: Record<ChangedLine['kind'], string> = { same: ' ', added: '+', removed: '-' };

type BlockRow = DiffRow | PatchPlace;

function Line({ kind, text, arriving }: ChangedLine & { arriving?: boolean }) {
  return <span className={arriving ? 'well-line arriving' : 'well-line'} data-change={kind === 'same' ? undefined : kind}>{MARK[kind]}{text}</span>;
}

function Row({ row, arriving }: { row: BlockRow; arriving?: boolean }) {
  const [open, setOpen] = useState(false);
  if (row.kind === 'place') return <span className="well-line well-place">{row.text}</span>;
  if (row.kind !== 'skipped') return <Line {...row} arriving={arriving} />;
  if (open) return row.lines.map((line, i) => <Line key={i} {...line} />);
  return (
    <button type="button" className="well-line well-skip" onClick={() => setOpen(true)}>
      {row.lines.length} unchanged lines
    </button>
  );
}

interface DiffBlockProps {
  path?: string;
  rows: readonly BlockRow[];
  /** What one can do with it, before the counts. */
  tools?: ReactNode;
  /** It is still being written: the blue block stands at its end. */
  arriving?: boolean;
}

/** The changes of one file: its path and how many lines came and went, over the lines themselves. */
export function DiffBlock({ path, rows, tools, arriving = false }: DiffBlockProps) {
  const count = (kind: ChangedLine['kind']) => rows.filter((row) => row.kind === kind).length;
  const added = count('added');
  const removed = count('removed');
  const [whole, setWhole] = useState(rows.length <= MOST_ROWS + WORTH_HIDING);
  const shown = whole || arriving ? rows : rows.slice(0, MOST_ROWS);

  return (
    <CodeWell
      title={path}
      side={(
        <>
          {tools}
          <span className="well-counts" role="img" aria-label={`${added} added, ${removed} removed`}>
            {added > 0 && <span className="text-(--code-added)">+{added}</span>}
            {removed > 0 && <span className="text-(--code-removed)">-{removed}</span>}
          </span>
        </>
      )}
      label={`Changes in ${path || 'a file'}`}
    >
      {shown.map((row, i) => <Row key={i} row={row} arriving={arriving && i === rows.length - 1} />)}
      {shown.length < rows.length && (
        <button type="button" className="well-line well-skip" onClick={() => setWhole(true)}>
          Show all {rows.length} lines
        </button>
      )}
    </CodeWell>
  );
}

interface DiffViewProps {
  oldText: string;
  newText: string;
  filePath?: string;
}

/** An edit as one column: what went in red, what came in green, some lines around them. */
export function DiffView({ oldText, newText, filePath }: DiffViewProps) {
  const rows = useMemo(() => foldUnchanged(changesBetween(oldText, newText)), [oldText, newText]);
  return <DiffBlock path={filePath} rows={rows} />;
}
