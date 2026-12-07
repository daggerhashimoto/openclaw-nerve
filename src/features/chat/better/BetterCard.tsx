import { Loader2 } from 'lucide-react';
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

/** The run card above the composer: progress while Better works, then the result and its actions. */
export function BetterCard({ run, onCancel, onDismiss, onApply, onUndo }: BetterCardProps) {
  const busy = run.phase === 'starting' || run.phase === 'running' || run.phase === 'cancelling';
  const tools = run.progress?.tools ?? [];
  const actionClass = 'rounded-[3px] border border-border bg-transparent px-2 py-0.5 text-[0.8rem] text-foreground transition-colors duration-[120ms] hover:bg-raised disabled:cursor-default disabled:opacity-50';
  return (
    <div
      data-better-card=""
      role="status"
      aria-live="polite"
      className="rounded-[3px] border border-border bg-card px-3 py-2 text-[0.8rem] leading-normal text-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {run.phase === 'error' ? (
          <span className="font-semibold">Better could not finish</span>
        ) : run.phase === 'cancelled' ? (
          <span className="font-semibold">Better stopped</span>
        ) : run.phase === 'done' ? (
          <span className="font-semibold">{run.readOnly ? BETTER_READ_ONLY_TITLE : 'Better rewrote your prompt'}</span>
        ) : (
          <>
            <Loader2 size={13} className="shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            <span className="font-semibold">{run.phase === 'cancelling' ? 'Stopping Better…' : 'Improving your prompt'}</span>
            <span className="text-muted-foreground">· {summaryText(run)}</span>
          </>
        )}
        {busy && (
          <button
            type="button"
            onClick={onCancel}
            disabled={run.phase === 'cancelling'}
            className={`ml-auto ${actionClass}`}
          >
            {run.phase === 'cancelling' ? 'Cancelling…' : 'Cancel'}
          </button>
        )}
      </div>
      {run.phase === 'error' && run.error && (
        <div className="mt-1 whitespace-pre-wrap break-words text-destructive">{run.error}</div>
      )}
      {busy && tools.length > 0 && (
        <div className="mt-1 flex max-h-24 flex-wrap gap-x-3 gap-y-0.5 overflow-y-auto text-muted-foreground">
          {tools.map((tool, index) => (
            <span
              key={`${tool.label}-${index}`}
              data-state={tool.state}
              title={tool.label}
              className={`inline-flex min-w-0 items-center gap-1.5 ${tool.state === 'ok' ? 'text-live-text' : tool.state === 'failed' ? 'text-destructive' : ''}`}
            >
              <span className="size-1.5 shrink-0 rounded-full bg-current opacity-70" aria-hidden="true" />
              <span className="truncate">{tool.label}</span>
            </span>
          ))}
        </div>
      )}
      {run.phase === 'done' && run.needsApply && (
        <div className="mt-1 text-muted-foreground">The draft changed while Better was working, so it was left alone.</div>
      )}
      {!busy && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {run.phase === 'done' && run.needsApply && (
            <button
              type="button"
              onClick={onApply}
              className="rounded-[3px] border border-operator/45 bg-transparent px-2 py-0.5 text-[0.8rem] font-semibold text-operator-text transition-colors duration-[120ms] hover:bg-raised"
            >
              Use this
            </button>
          )}
          {run.phase === 'done' && run.appliedAt !== undefined && (
            <button type="button" onClick={onUndo} className={actionClass}>Undo</button>
          )}
          <button type="button" onClick={onDismiss} className={actionClass}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
