import { useCallback, useSyncExternalStore } from 'react';

const read = (query: string) => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null);

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const media = read(query);
    media?.addEventListener?.('change', listener);
    return () => media?.removeEventListener?.('change', listener);
  }, [query]);
  return useSyncExternalStore(subscribe, () => read(query)?.matches ?? false);
}
