import { useSyncExternalStore } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';

const inUse = () => document.visibilityState !== 'hidden' && readOnlineStatus();

function watch(changed: () => void) {
  const unsubscribe = subscribeToOnlineStatus(changed);
  document.addEventListener('visibilitychange', changed);
  return () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', changed);
  };
}

/** Somebody can see the page and the browser is online. What reads by itself waits until both are true. */
export function usePageInUse(): boolean {
  return useSyncExternalStore(watch, inUse);
}
