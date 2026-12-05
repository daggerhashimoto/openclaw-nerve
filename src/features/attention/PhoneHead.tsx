import { cn } from '@/lib/utils';

/**
 * A section's heading on the phone board: a quiet label and its count, with room for a control at
 * the right. The id takes focus for jumps (`g s`, the palette's Go to Today).
 */
export function PhoneHead({
  id,
  title,
  count,
  tone = 'plain',
  countTestId,
  aside,
}: {
  id: string;
  title: string;
  count?: number;
  tone?: 'plain' | 'live' | 'error' | 'operator';
  countTestId?: string;
  aside?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-2 px-4">
      <h2
        id={id}
        tabIndex={-1}
        className="m-0 flex min-w-0 items-baseline gap-1.5 text-[0.867rem] font-semibold text-muted-foreground outline-none"
      >
        {title}
        {count !== undefined && (
          <span
            data-testid={countTestId}
            className={cn(
              'font-mono font-medium tabular',
              tone === 'live'
                ? 'text-live-text'
                : tone === 'error'
                  ? 'text-destructive'
                  : tone === 'operator'
                    ? 'text-operator-text'
                    : 'text-foreground',
            )}
          >
            {count}
          </span>
        )}
      </h2>
      <span className="flex-1" />
      {aside}
    </div>
  );
}
