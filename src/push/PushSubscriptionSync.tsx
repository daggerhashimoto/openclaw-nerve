import { useEffect } from 'react';
import { syncPushSubscription } from './subscription';

/**
 * Renderless: once per app start, repair a push subscription the operator has
 * already enabled (rotated VAPID key, server lost the record). It never asks
 * for permission and does nothing on a device that has not opted in.
 */
export function PushSubscriptionSync() {
  useEffect(() => {
    void syncPushSubscription();
  }, []);
  return null;
}
