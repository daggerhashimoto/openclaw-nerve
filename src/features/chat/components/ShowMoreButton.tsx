import { useCallback, useEffect, useRef, useState } from 'react';

const linkButtonClass =
  'cursor-pointer rounded-sm text-foreground underline underline-offset-2 transition-colors duration-[120ms] hover:text-primary disabled:cursor-default disabled:no-underline disabled:text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';

/**
 * Under a message chat.history cut short: it says so, and reads the rest when asked. While the read
 * is out it says so; when it fails it says why and offers to try again. The row is replaced with the
 * whole message when the read lands, so this goes away by itself.
 */
export function ShowMoreButton({ onShowMore }: { onShowMore: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const read = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    setState('loading');
    setError(null);
    try {
      await onShowMore();
      if (mounted.current) setState('idle');
    } catch (err) {
      if (!mounted.current) return;
      setState('error');
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [onShowMore]);

  return (
    <div className="mt-1.5 text-[0.8rem] text-muted-foreground" data-testid="show-more">
      {state === 'error' ? (
        <span role="alert" title={error ?? undefined}>
          Could not load the rest of this message.{' '}
          <button type="button" onClick={read} className={linkButtonClass}>Retry</button>
        </span>
      ) : (
        <span>
          <span aria-hidden="true">… </span>
          <button
            type="button"
            onClick={read}
            disabled={state === 'loading'}
            aria-busy={state === 'loading'}
            className={linkButtonClass}
          >
            {state === 'loading' ? 'Loading the rest' : 'Show more'}
          </button>
        </span>
      )}
    </div>
  );
}
