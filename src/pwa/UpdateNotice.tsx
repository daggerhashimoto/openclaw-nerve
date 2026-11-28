import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  applyServiceWorkerUpdate,
  getServiceWorkerStatus,
  subscribeServiceWorkerStatus,
  type ServiceWorkerStatus,
} from './register';

interface UpdateNoticeProps {
  /** Test/embedding override; the app uses the live registration store. */
  status?: ServiceWorkerStatus;
  onReload?: () => void;
}

/**
 * Slim banner shown when a new deploy is installed and waiting.
 *
 * Per docs/PWA.md the worker never activates under a running page; the
 * operator chooses Reload, which posts SKIP_WAITING and reloads once.
 */
export function UpdateNotice({ status: statusOverride, onReload }: UpdateNoticeProps = {}) {
  const liveStatus = useServiceWorkerStatus();
  const status = statusOverride ?? liveStatus;

  if (status !== 'update-available') return null;

  // Portal to body: the app shell creates its own stacking context, so a
  // fixed banner inside it can sit under a dialog overlay (e.g. Connect).
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-auto fixed bottom-4 left-1/2 z-[100] flex max-w-[calc(100vw-1.067rem)] -translate-x-1/2 items-center gap-3 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[0.867rem] text-foreground nerve-menu-shadow"
    >
      <span className="min-w-0 leading-5">A new version of Nerve is available.</span>
      <button
        type="button"
        onClick={onReload ?? applyServiceWorkerUpdate}
        className="shell-chip shrink-0"
      >
        Reload
      </button>
    </div>,
    document.body,
  );
}

/** React binding for the registration status. */
function useServiceWorkerStatus(): ServiceWorkerStatus {
  return useSyncExternalStore(subscribeServiceWorkerStatus, getServiceWorkerStatus, getServiceWorkerStatus);
}
