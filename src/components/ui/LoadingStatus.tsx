import { MorphPane } from './MorphPane';

/** A quiet row in a list, or a centered marker in an otherwise empty panel. */
export function LoadingStatus({ label, fill = false }: { label: string; fill?: boolean }) {
  return (
    <div
      role="status"
      aria-atomic="true"
      className={`nerve-loading flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 px-3 text-[0.8rem] text-muted-foreground ${fill ? 'h-full flex-1 justify-center' : ''}`}
    >
      <MorphPane state="live" activity="thinking" tokens={0} />
      <span className="truncate">{label}</span>
    </div>
  );
}
