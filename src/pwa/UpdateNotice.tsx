import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { WordButton } from '@/components/ui/WordButton';
import {
  applyServiceWorkerUpdate,
  getServiceWorkerStatus,
  subscribeServiceWorkerStatus,
  type ServiceWorkerStatus,
} from './register';

const LATER_MS = 60 * 60_000;

interface UpdateNoticeProps {
  /** Test/embedding override; the app uses the live registration store. */
  status?: ServiceWorkerStatus;
  onReload?: () => void;
}

/**
 * Says that a new version is installed and waits. It stands above the message box, so it never lies
 * on Send, and Later puts it away for an hour.
 *
 * Per docs/PWA.md the worker never activates under a running page; the
 * operator chooses Reload, which posts SKIP_WAITING and reloads once.
 */
export function UpdateNotice({ status: statusOverride, onReload }: UpdateNoticeProps = {}) {
  const liveStatus = useServiceWorkerStatus();
  const status = statusOverride ?? liveStatus;
  const [later, setLater] = useState(false);
  useEffect(() => {
    if (!later) return;
    const timer = setTimeout(() => setLater(false), LATER_MS);
    return () => clearTimeout(timer);
  }, [later]);

  if (status !== 'update-available' || later) return null;

  // Portal to body: the app shell creates its own stacking context, so a
  // fixed banner inside it can sit under a dialog overlay (e.g. Connect).
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="toast surface-float type-text pointer-events-auto fixed bottom-[calc(env(safe-area-inset-bottom,0px)+190rem/15)] left-1/2 z-[100] w-max max-w-[calc(100vw-1.0667rem)] -translate-x-1/2 text-heading"
    >
      <span className="min-w-0">A new version of Nerve is available.</span>
      <WordButton tone="info" onClick={onReload ?? applyServiceWorkerUpdate}>Reload</WordButton>
      <WordButton onClick={() => setLater(true)}>Later</WordButton>
    </div>,
    document.body,
  );
}

/** React binding for the registration status. */
function useServiceWorkerStatus(): ServiceWorkerStatus {
  return useSyncExternalStore(subscribeServiceWorkerStatus, getServiceWorkerStatus, getServiceWorkerStatus);
}
