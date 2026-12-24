import { useCallback, useEffect, useRef, useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';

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
    <p className="show-more" data-testid="show-more">
      {state === 'error' ? (
        <span role="alert" title={error ?? undefined}>
          Could not load the rest of this message. <WordButton tone="ink" onClick={read}>Retry</WordButton>
        </span>
      ) : (
        <WordButton tone="ink" disabled={state === 'loading'} aria-busy={state === 'loading'} onClick={read}>
          {state === 'loading' ? 'Loading the rest' : 'Show more'}
        </WordButton>
      )}
    </p>
  );
}
