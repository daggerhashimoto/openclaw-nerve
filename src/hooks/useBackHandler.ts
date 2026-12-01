import { useContext, useEffect, useRef } from 'react';
import { BACK_PRIORITY_OVERLAY, type BackHandler } from '@/pwa/backNavigation';
import { BackNavigationContext } from '@/pwa/backNavigationContext';

/**
 * While `enabled` is true, an Android hardware back press closes this surface instead
 * of leaving the page. The newest/highest-priority handler wins.
 *
 * Use it for drawers, dialogs, lightboxes and panels that are not Radix dialogs. A
 * Radix `DialogContent` registers itself from `src/components/ui/dialog.tsx`.
 */
export function useBackHandler(
  enabled: boolean,
  onBack: BackHandler,
  priority = BACK_PRIORITY_OVERLAY,
): void {
  const navigator = useContext(BackNavigationContext);
  const handlerRef = useRef(onBack);

  useEffect(() => {
    handlerRef.current = onBack;
  }, [onBack]);

  useEffect(() => {
    if (!enabled || !navigator) return;
    return navigator.register(() => handlerRef.current(), priority);
  }, [enabled, navigator, priority]);
}
