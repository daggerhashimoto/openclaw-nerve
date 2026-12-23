/** Says that a plan could not be read, and reads it again on a press. */
export function ProgressReadError({ reload }: { reload: () => void }) {
  return (
    <div role="status" className="flex items-center gap-2 px-3 text-[0.867rem] text-muted-foreground">
      Couldn’t load task progress.
      <button type="button" className="min-h-8 cursor-pointer underline" onClick={reload}>Retry</button>
    </div>
  );
}
