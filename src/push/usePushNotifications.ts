import { useCallback, useEffect, useRef, useState } from 'react';
import {
  disablePush,
  enablePush,
  loadPushSnapshot,
  sendTestPush,
  type PushSnapshot,
} from './subscription';

export type PushBusy = 'enable' | 'disable' | 'test' | null;

export interface PushNotice {
  tone: 'ok' | 'error';
  text: string;
}

export interface PushNotificationsState {
  /** `null` until the first check finishes. */
  snapshot: PushSnapshot | null;
  busy: PushBusy;
  notice: PushNotice | null;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
  sendTest: () => Promise<void>;
}

/**
 * State and actions behind the Settings notifications row. `enable` must be
 * called from a click handler: it is the only place the permission prompt
 * can appear.
 */
export function usePushNotifications(): PushNotificationsState {
  const [snapshot, setSnapshot] = useState<PushSnapshot | null>(null);
  const [busy, setBusy] = useState<PushBusy>(null);
  const [notice, setNotice] = useState<PushNotice | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await loadPushSnapshot();
      if (mounted.current) setSnapshot(next);
    } catch {
      if (mounted.current) setSnapshot({ status: 'disabled' });
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    loadPushSnapshot()
      .then((next) => {
        if (mounted.current) setSnapshot(next);
      })
      .catch(() => {
        if (mounted.current) setSnapshot({ status: 'disabled' });
      });
    return () => {
      mounted.current = false;
    };
  }, []);

  const enable = useCallback(async () => {
    setBusy('enable');
    setNotice(null);
    // No awaits before this call: the permission prompt needs the click's user gesture.
    const result = await enablePush();
    if (!mounted.current) return;
    if (result.ok) {
      setNotice({ tone: 'ok', text: 'Notifications are on for this device.' });
    } else {
      setNotice({ tone: 'error', text: result.message });
    }
    await refresh();
    if (mounted.current) setBusy(null);
  }, [refresh]);

  const disable = useCallback(async () => {
    setBusy('disable');
    setNotice(null);
    try {
      await disablePush();
      if (mounted.current) setNotice({ tone: 'ok', text: 'Notifications are off for this device.' });
    } catch {
      if (mounted.current) setNotice({ tone: 'error', text: 'Could not turn notifications off. Try again.' });
    }
    await refresh();
    if (mounted.current) setBusy(null);
  }, [refresh]);

  const sendTest = useCallback(async () => {
    const endpoint = snapshot?.endpoint;
    if (!endpoint) return;
    setBusy('test');
    setNotice(null);
    const result = await sendTestPush(endpoint);
    if (!mounted.current) return;
    setNotice({ tone: result.ok ? 'ok' : 'error', text: result.message });
    setBusy(null);
  }, [snapshot?.endpoint]);

  return { snapshot, busy, notice, enable, disable, sendTest };
}
