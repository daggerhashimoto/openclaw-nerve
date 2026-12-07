import { Bell, BellOff } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { isNerveIosApp, isNerveNativeApp } from '@/pwa/nerveAndroid';
import type { PushSnapshot, PushUnsupportedReason } from './subscription';
import { usePushNotifications, type PushBusy, type PushNotice } from './usePushNotifications';

export interface NotificationsRowProps {
  /** `null` while the first check is running. */
  snapshot: PushSnapshot | null;
  busy?: PushBusy;
  notice?: PushNotice | null;
  onEnable: () => void;
  onDisable: () => void;
  onTest: () => void;
}

function unsupportedCopy(reason: PushUnsupportedReason | undefined): string {
  switch (reason) {
    case 'dev-build':
      return 'Notifications are available in the production build and the installed app.';
    case 'insecure-context':
      return 'Notifications need a secure (HTTPS) connection to Nerve.';
    default:
      return 'This browser does not support push notifications.';
  }
}

function describe(snapshot: PushSnapshot | null): string {
  if (!snapshot) return 'Checking this device…';
  switch (snapshot.status) {
    case 'enabled':
      return 'This device is notified when an agent calls or needs you, even when Nerve is closed.';
    case 'disabled':
      return 'Get notified on this device when an agent calls or needs you.';
    case 'denied':
      return 'Blocked in your browser settings. Allow notifications for this site, then reload.';
    case 'unconfigured':
      return 'Push notifications are not set up on this server.';
    case 'ios-needs-install':
      return 'On iPhone and iPad, notifications work from the Home Screen app. Tap Share, choose “Add to Home Screen”, then open Nerve from there.';
    case 'unsupported':
      return unsupportedCopy(snapshot.reason);
  }
}

function RowHeading({ Icon, description }: { Icon: typeof Bell; description: string }) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <Icon size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="text-[0.867rem] font-medium text-foreground" id="push-notifications-label">
          Notifications
        </p>
        <p className="text-[0.8rem] text-muted-foreground" data-testid="push-notifications-description">
          {description}
        </p>
      </div>
    </div>
  );
}

/**
 * Settings row for push notifications on this device.
 *
 * Presentational: the permission prompt only ever happens inside `onEnable`,
 * which the switch calls from its click. Nothing prompts on first paint.
 */
export function NotificationsRow({
  snapshot,
  busy = null,
  notice = null,
  onEnable,
  onDisable,
  onTest,
}: NotificationsRowProps) {
  const status = snapshot?.status;
  const canToggle = status === 'enabled' || status === 'disabled';
  const enabled = status === 'enabled';
  const Icon = enabled ? Bell : BellOff;

  return (
    <div className="settings-row flex-col items-stretch gap-2">
      <div className="flex items-start justify-between gap-3">
        <RowHeading Icon={Icon} description={describe(snapshot)} />
        {canToggle && (
          <Switch
            checked={enabled}
            disabled={busy !== null}
            onCheckedChange={(next) => (next ? onEnable() : onDisable())}
            aria-labelledby="push-notifications-label"
          />
        )}
      </div>

      {enabled && (
        <div className="pl-7">
          <button
            type="button"
            onClick={onTest}
            disabled={busy !== null}
            className="cockpit-toolbar-button w-full justify-center sm:w-auto"
          >
            {busy === 'test' ? 'Sending…' : 'Send test notification'}
          </button>
        </div>
      )}

      {notice && (
        <p
          role="status"
          className={`pl-7 text-[0.8rem] ${notice.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}

/**
 * Inside a Nerve native app the WebView has no web push (no `PushManager`),
 * and the app rings calls itself, so the browser-push row would only say the
 * browser cannot be notified. Say where calls ring and where their setup is.
 */
function AppNotificationsRow() {
  const where = isNerveIosApp()
    ? "Tap the gear on Nerve's main screen."
    : "Open Call setup from the app icon's long-press menu.";
  return (
    <div className="settings-row">
      <RowHeading
        Icon={Bell}
        description={`Calls ring through the Nerve app. ${where}`}
      />
    </div>
  );
}

function WebNotificationsSettings() {
  const { snapshot, busy, notice, enable, disable, sendTest } = usePushNotifications();
  return (
    <NotificationsRow
      snapshot={snapshot}
      busy={busy}
      notice={notice}
      onEnable={() => {
        void enable();
      }}
      onDisable={() => {
        void disable();
      }}
      onTest={() => {
        void sendTest();
      }}
    />
  );
}

/** The live Settings row, wired to this device's push state. */
export function NotificationsSettings() {
  return isNerveNativeApp() ? <AppNotificationsRow /> : <WebNotificationsSettings />;
}
