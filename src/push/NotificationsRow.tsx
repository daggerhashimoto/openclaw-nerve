import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { SettingNote, SettingRow } from '@/features/settings/parts';
import { isNerveAndroidApp } from '@/pwa/nerveAndroid';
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
      return 'Notifications work in the production build and in the installed app.';
    case 'insecure-context':
      return 'Notifications need a secure connection to Nerve (HTTPS).';
    default:
      return 'This browser cannot show push notifications.';
  }
}

function describe(snapshot: PushSnapshot | null): string {
  if (!snapshot) return 'Checking this device.';
  switch (snapshot.status) {
    case 'enabled':
      return 'This device tells you when an agent calls or needs you, also while Nerve is closed.';
    case 'disabled':
      return 'This device can tell you when an agent calls or needs you.';
    case 'denied':
      return 'Your browser blocks them. Allow notifications for this site, then reload.';
    case 'unconfigured':
      return 'Push notifications are not set up on this server.';
    case 'ios-needs-install':
      return 'On iPhone and iPad they work in the app on the Home Screen. Tap Share, choose “Add to Home Screen”, then open Nerve from there.';
    case 'unsupported':
      return unsupportedCopy(snapshot.reason);
  }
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

  return (
    <>
      <SettingRow
        label="Notifications"
        labelId="push-notifications-label"
        hint={<span data-testid="push-notifications-description">{describe(snapshot)}</span>}
      >
        {canToggle && (
          <Switch
            checked={enabled}
            disabled={busy !== null}
            onCheckedChange={(next) => (next ? onEnable() : onDisable())}
            aria-labelledby="push-notifications-label"
          />
        )}
      </SettingRow>
      {enabled && (
        <div className="pb-[0.8rem]">
          <Button size="small" onClick={onTest} busy={busy === 'test'} disabled={busy !== null && busy !== 'test'}>Send a test notification</Button>
        </div>
      )}
      {notice && <SettingNote state={notice.tone === 'error' ? 'error' : 'ran'} role="status">{notice.text}</SettingNote>}
    </>
  );
}

/**
 * Inside the Android app the WebView has no web push (no `PushManager`), and
 * the app rings calls itself, so the browser-push row would only say the
 * browser cannot be notified. Say where calls ring and where their setup is.
 */
function AppNotificationsRow() {
  return (
    <SettingRow
      label="Notifications"
      hint="Calls ring through the Nerve app. Hold the app's icon and open Call setup to change how."
    />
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
  return isNerveAndroidApp() ? <AppNotificationsRow /> : <WebNotificationsSettings />;
}
