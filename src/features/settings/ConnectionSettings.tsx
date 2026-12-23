import { useId, useState } from 'react';
import { RefreshCw, Eye, EyeOff, RotateCw } from 'lucide-react';
import { DEFAULT_GATEWAY_WS } from '@/lib/constants';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import type { PaneState } from '@/lib/paneState';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { SettingRow, SettingsPart } from './parts';

interface ConnectionSettingsProps {
  url: string;
  token: string;
  onUrlChange: (url: string) => void;
  onTokenChange: (token: string) => void;
  onReconnect: () => void;
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  onGatewayRestart?: () => void;
  gatewayRestarting?: boolean;
}

/** The lamp and words of the status bar, so both say the same. */
const STATES: Record<ConnectionSettingsProps['connectionState'], { lamp: PaneState; label: string }> = {
  connected: { lamp: 'off', label: 'Connected' },
  connecting: { lamp: 'operator', label: 'Connecting' },
  reconnecting: { lamp: 'operator', label: 'Reconnecting' },
  disconnected: { lamp: 'error', label: 'Disconnected' },
};

/** Settings > Connection: the gateway's address and token, connecting again, and its restart. */
export function ConnectionSettings({
  url,
  token,
  onUrlChange,
  onTokenChange,
  onReconnect,
  connectionState,
  onGatewayRestart,
  gatewayRestarting = false,
}: ConnectionSettingsProps) {
  const [showToken, setShowToken] = useState(false);
  const ids = useId();
  // Restart runs `openclaw gateway restart` on this host: only for a gateway that can be restarted the
  // OpenClaw way. One that lists its methods without gateway.restart.request is something else.
  const restartAbsent = useGatewayLacks('gateway.restart.request');
  const { lamp, label } = STATES[connectionState];
  // Reconnect stays available while the socket retries: it applies a new URL or token at once.
  const busy = connectionState === 'connecting';

  return (
    <>
      <SettingsPart name="Gateway">
        <SettingRow label={<span className="inline-flex items-center gap-[0.6667rem]"><Lamp state={lamp} />{label}</span>}>
          <Button size="row" onClick={onReconnect} disabled={busy} title="Connect again, with the address and token below" aria-label="Reconnect">
            <RefreshCw aria-hidden="true" className={connectionState === 'reconnecting' ? 'animate-spin' : ''} />
            <span>Reconnect</span>
          </Button>
        </SettingRow>
        <SettingRow stacked label="Address" htmlFor={`${ids}-url`} hint="The gateway on this machine, or one you reach over the network.">
          <Input id={`${ids}-url`} mono type="text" value={url} onChange={(event) => onUrlChange(event.target.value)} spellCheck={false} placeholder={DEFAULT_GATEWAY_WS} />
        </SettingRow>
        <SettingRow stacked label="Token" htmlFor={`${ids}-token`} hint="Leave it empty when the gateway asks for none.">
          <Input
            id={`${ids}-token`}
            mono
            type={showToken ? 'text' : 'password'}
            value={token}
            onChange={(event) => onTokenChange(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            className="pr-0"
            end={<ToolButton icon={showToken ? EyeOff : Eye} label={showToken ? 'Hide token' : 'Show token'} onClick={() => setShowToken(!showToken)} />}
          />
        </SettingRow>
      </SettingsPart>

      {onGatewayRestart && !restartAbsent && (
        <SettingsPart name="Restart">
          <SettingRow label="Restart the gateway" hint="Helps when pairing, models or background work are stuck. Chats are interrupted for a moment.">
            <Button size="row" onClick={onGatewayRestart} disabled={gatewayRestarting}>
              <RotateCw aria-hidden="true" className={gatewayRestarting ? 'animate-spin' : ''} />
              {gatewayRestarting ? 'Restarting' : 'Restart'}
            </Button>
          </SettingRow>
        </SettingsPart>
      )}
    </>
  );
}
