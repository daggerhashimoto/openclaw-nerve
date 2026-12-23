import { Diamond } from '@/components/ui/Diamond';
import { Lamp } from '@/components/ui/Lamp';
import { WordButton } from '@/components/ui/WordButton';
import { BoxRow } from '../box/BoxRow';
import type { BetterRun } from './store';

export const BETTER_READ_ONLY_TITLE = 'Better rewrote your prompt read-only: this chat did not let it run commands';

export interface BetterCardProps {
  run: BetterRun;
  onCancel: () => void;
  onDismiss: () => void;
  onApply: () => void;
  onUndo: () => void;
}

function summaryText(run: BetterRun): string {
  const progress = run.progress;
  if (!progress || !progress.toolCount) return 'Reading this chat';
  const tools = `${progress.toolCount} tool${progress.toolCount === 1 ? '' : 's'}`;
  return progress.failedCount ? `${tools} · ${progress.failedCount} failed` : tools;
}

function titleOf({ phase, readOnly }: BetterRun): string {
  switch (phase) {
    case 'error': return 'Better could not finish';
    case 'cancelled': return 'Better stopped';
    case 'done': return readOnly ? BETTER_READ_ONLY_TITLE : 'Better rewrote your prompt';
    case 'cancelling': return 'Stopping Better';
    default: return 'Improving your prompt';
  }
}

/** Better as a line in the message box: what it reads while it works, then the result and what to do with it. */
export function BetterCard({ run, onCancel, onDismiss, onApply, onUndo }: BetterCardProps) {
  const { phase, error, needsApply } = run;
  const busy = phase === 'starting' || phase === 'running' || phase === 'cancelling';
  const tools = run.progress?.tools ?? [];
  const failed = phase === 'error';
  return (
    <div data-better-card="" role="status" aria-live="polite">
      <BoxRow
        size={48}
        mark={busy ? <Diamond state="now" /> : <Lamp state={failed ? 'error' : 'off'} />}
        actions={busy ? (
          <WordButton disabled={phase === 'cancelling'} onClick={onCancel}>{phase === 'cancelling' ? 'Cancelling' : 'Cancel'}</WordButton>
        ) : (
          <>
            {phase === 'done' && needsApply && <WordButton tone="ink" onClick={onApply}>Use this</WordButton>}
            {phase === 'done' && run.appliedAt !== undefined && <WordButton onClick={onUndo}>Undo</WordButton>}
            <WordButton onClick={onDismiss}>Dismiss</WordButton>
          </>
        )}
      >
        <span className="text-heading">{titleOf(run)}</span>
        {busy && <span className="type-small">{summaryText(run)}</span>}
        {failed && error && <span className="better-error">{error}</span>}
        {busy && tools.length > 0 && (
          <span className="better-tools type-small">
            {tools.map((tool, index) => (
              <span key={`${tool.label}-${index}`} data-state={tool.state} title={tool.label} className="better-tool">{tool.label}</span>
            ))}
          </span>
        )}
        {phase === 'done' && needsApply && <span className="type-small">The draft changed while Better was working, so it was left alone.</span>}
      </BoxRow>
    </div>
  );
}
