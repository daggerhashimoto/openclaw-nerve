import type { ReactNode } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import type { PaneState } from '@/lib/paneState';

interface ConnectionMessagesProps {
  /** The browser has a network. While it has none, that is the plainest truth and the only message. */
  online: boolean;
  /** The view on screen says itself that it is offline. */
  saysOffline?: boolean;
  reconnecting: boolean;
  /** Which try to reconnect this is. */
  attempt: number;
  restarting: boolean;
  /** How a restart of the gateway ended. */
  notice: { ok: boolean; message: string } | null;
  onDismissNotice: () => void;
}

const LOOK = 'frame-message surface-float type-text';

function Message({ state, children }: { state: PaneState; children: ReactNode }) {
  return (
    <div role="status" aria-live="polite" className={LOOK}>
      <Lamp state={state} />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

/** What the connection has to say, one message at a time, floating under the top bar so nothing moves. */
export function ConnectionMessages({
  online, saysOffline = false, reconnecting, attempt, restarting, notice, onDismissNotice,
}: ConnectionMessagesProps) {
  if (!online) {
    return saysOffline ? null : (
      <Message state="error">Offline. The gateway is unreachable and messages will not send.</Message>
    );
  }
  if (restarting) return <Message state="live">Gateway restarting…</Message>;
  if (notice) {
    return (
      <button
        type="button"
        title="Close"
        onClick={onDismissNotice}
        className={`${LOOK} cursor-pointer hover:text-heading`}
      >
        <Lamp state={notice.ok ? 'off' : 'error'} />
        <span className="min-w-0">{notice.message}</span>
      </button>
    );
  }
  if (reconnecting) {
    return (
      <Message state="error">Signal lost. Reconnecting{attempt > 1 ? `, attempt ${attempt}` : ''}.</Message>
    );
  }
  return null;
}
