import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SettingRow } from '@/features/settings/parts';
import { promptInstall, useInstallState, type InstallPromptState } from './install';

interface InstallAppRowProps {
  /** Test/embedding override; the Settings drawer uses the live store. */
  state?: InstallPromptState;
  onInstall?: () => void;
}

/**
 * Settings row for installing Nerve as an app.
 *
 * - Chromium/Android: shows an "Install app" button backed by
 *   `beforeinstallprompt`.
 * - iOS: shows Share → Add to Home Screen guidance (no prompt API there).
 * - Already installed or unsupported: renders nothing.
 */
export function InstallAppRow({ state: stateOverride, onInstall }: InstallAppRowProps = {}) {
  const liveState = useInstallState();
  const state = stateOverride ?? liveState;

  if (state.mode === 'installed' || state.mode === 'unavailable') return null;

  return (
    <SettingRow
      label="Nerve as an app"
      hint={state.mode === 'ios-guidance'
        ? 'Open Share, then choose “Add to Home Screen”.'
        : 'A window of its own. It opens even when the gateway cannot be reached.'}
    >
      {state.mode === 'prompt' && (
        <Button size="row" onClick={onInstall ?? (() => { void promptInstall(); })}>
          <Download aria-hidden="true" />Install app
        </Button>
      )}
    </SettingRow>
  );
}
