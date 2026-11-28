import { Download, Share } from 'lucide-react';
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

  const isIos = state.mode === 'ios-guidance';
  const Icon = isIos ? Share : Download;

  return (
    <div className="settings-row">
      <div className="flex min-w-0 items-center gap-3">
        <Icon size={16} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <p className="text-[0.867rem] font-medium text-foreground">Install app</p>
          {isIos ? (
            <p className="text-[0.8rem] text-muted-foreground">
              Open Share, then choose “Add to Home Screen”.
            </p>
          ) : (
            <p className="text-[0.8rem] text-muted-foreground">
              Standalone window and an offline shell for this gateway.
            </p>
          )}
        </div>
      </div>
      {state.mode === 'prompt' && (
        <button
          type="button"
          onClick={onInstall ?? (() => { void promptInstall(); })}
          className="cockpit-toolbar-button w-full justify-center sm:ml-auto sm:w-auto"
        >
          <Download size={14} aria-hidden="true" />
          <span>Install app</span>
        </button>
      )}
    </div>
  );
}
