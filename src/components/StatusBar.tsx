import { useEffect, useState } from 'react';
import { ContextMeter } from './ContextMeter';
import { UpdateBadge } from './UpdateBadge';
import { HostReadout } from '@/features/system/HostReadout';
import { Lamp } from '@/components/ui/Lamp';
import type { PaneState } from '@/lib/paneState';
import { timeAgo } from '@/lib/formatting';

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/** Props for {@link StatusBar}. */
interface StatusBarProps {
  /** Current WebSocket connection state to the gateway. */
  connectionState: ConnectionState;
  /** Context tokens consumed in the open chat (omit to hide the meter). */
  contextTokens?: number;
  /** Context window limit in tokens (omit to hide the meter). */
  contextLimit?: number;
  /** Open chat's last heartbeat, epoch milliseconds: the tooltip of the connection. */
  lastHeartbeatAt?: number | null;
  /** The host readout polls half as often in performance mode. */
  performanceMode?: boolean;
  /** Show the host's CPU, memory and disk (the Appearance toggle). Nothing is requested while this is off. */
  showResources?: boolean;
  /** Opens Settings on the Host tab; the readout is a button for it. */
  onOpenResources?: () => void;
}

const CONNECTION: Record<ConnectionState, { lamp: PaneState | null; label: string }> = {
  connected: { lamp: null, label: 'Connected' },
  reconnecting: { lamp: 'operator', label: 'Reconnecting' },
  connecting: { lamp: 'operator', label: 'Connecting' },
  disconnected: { lamp: 'error', label: 'Disconnected' },
};

/** "Last heartbeat 3m ago", kept current while the page is open. */
function useHeartbeatWords(lastHeartbeatAt: number | null | undefined): string | undefined {
  const [, setTick] = useState(0);
  const at = lastHeartbeatAt != null ? new Date(lastHeartbeatAt) : null;
  const known = at !== null && !Number.isNaN(at.getTime());
  useEffect(() => {
    if (!known) return;
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [known]);
  if (!known) return undefined;
  const age = timeAgo(at);
  return `Last heartbeat ${age === 'now' ? 'just now' : `${age} ago`}, ${at.toLocaleString()}`;
}

/**
 * The line at the foot of the window: the connection, how full the open chat's context is, the
 * host when asked for, and the version. It has no counts of agents: the top bar has them.
 */
export function StatusBar({
  connectionState,
  contextTokens,
  contextLimit,
  lastHeartbeatAt,
  performanceMode = false,
  showResources = false,
  onOpenResources,
}: StatusBarProps) {
  const { lamp, label } = CONNECTION[connectionState];
  const heartbeat = useHeartbeatWords(lastHeartbeatAt);

  return (
    <div className="status-bar">
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        title={heartbeat}
        className="inline-flex shrink-0 items-center gap-[0.5333rem]"
      >
        {lamp && <Lamp state={lamp} />}
        <span className={lamp ? 'text-foreground' : undefined}>{label}</span>
      </span>

      {contextTokens != null && contextLimit != null && contextLimit > 0 && (
        <ContextMeter used={contextTokens} limit={contextLimit} />
      )}

      {showResources && onOpenResources && <HostReadout onOpen={onOpenResources} performanceMode={performanceMode} />}

      <span className="ml-auto flex shrink-0 items-center gap-[0.8rem]">
        <UpdateBadge />
        <span className="status-version type-mono">v{__APP_VERSION__}</span>
      </span>
    </div>
  );
}
