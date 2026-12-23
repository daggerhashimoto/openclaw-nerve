import { Lamp } from './Lamp';

/** A quiet row in a list, or a centered marker in an otherwise empty panel. */
export function LoadingStatus({ label, fill = false }: { label: string; fill?: boolean }) {
  return (
    <div
      role="status"
      aria-atomic="true"
      className={`nerve-loading type-small flex min-h-[2.1333rem] min-w-0 items-center gap-[0.6667rem] px-[1.0667rem] ${fill ? 'h-full flex-1 justify-center' : ''}`}
    >
      <Lamp state="live" />
      <span className="truncate">{label}</span>
    </div>
  );
}
