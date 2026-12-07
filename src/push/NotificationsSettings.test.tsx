/** The live Settings row: hook + row wired to a mocked client push flow. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const loadPushSnapshot = vi.fn();
const enablePush = vi.fn();
const disablePush = vi.fn();
const sendTestPush = vi.fn();

vi.mock('./subscription', () => ({
  loadPushSnapshot: (...args: unknown[]) => loadPushSnapshot(...args),
  enablePush: (...args: unknown[]) => enablePush(...args),
  disablePush: (...args: unknown[]) => disablePush(...args),
  sendTestPush: (...args: unknown[]) => sendTestPush(...args),
}));

import { NotificationsSettings } from './NotificationsRow';

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  loadPushSnapshot.mockReset();
  enablePush.mockReset();
  disablePush.mockReset();
  sendTestPush.mockReset();
});

describe('NotificationsSettings', () => {
  it('checks the device on mount but never enables or prompts by itself', async () => {
    loadPushSnapshot.mockResolvedValue({ status: 'disabled' });

    render(<NotificationsSettings />);

    expect(await screen.findByRole('switch', { name: 'Notifications' })).toHaveAttribute('aria-checked', 'false');
    expect(loadPushSnapshot).toHaveBeenCalledTimes(1);
    expect(enablePush).not.toHaveBeenCalled();
  });

  it('enables on click, then shows the enabled state and a confirmation', async () => {
    loadPushSnapshot
      .mockResolvedValueOnce({ status: 'disabled' })
      .mockResolvedValueOnce({ status: 'enabled', endpoint: 'https://fcm.googleapis.com/x' });
    enablePush.mockResolvedValue({ ok: true, endpoint: 'https://fcm.googleapis.com/x' });

    render(<NotificationsSettings />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Notifications' }));

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Notifications' })).toHaveAttribute('aria-checked', 'true'),
    );
    expect(enablePush).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Notifications are on for this device.');
    expect(screen.getByRole('button', { name: 'Send test notification' })).toBeInTheDocument();
  });

  it('shows the failure and stays off when permission is denied', async () => {
    loadPushSnapshot.mockResolvedValue({ status: 'disabled' });
    enablePush.mockResolvedValue({ ok: false, reason: 'denied', message: 'Notifications are blocked.' });

    render(<NotificationsSettings />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Notifications' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Notifications are blocked.');
    expect(screen.getByRole('switch', { name: 'Notifications' })).toHaveAttribute('aria-checked', 'false');
  });

  it('sends a test push to this device and reports the outcome', async () => {
    loadPushSnapshot.mockResolvedValue({ status: 'enabled', endpoint: 'https://fcm.googleapis.com/x' });
    sendTestPush.mockResolvedValue({ ok: true, message: 'Test notification sent.' });

    render(<NotificationsSettings />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send test notification' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Test notification sent.'));
    expect(sendTestPush).toHaveBeenCalledWith('https://fcm.googleapis.com/x');
  });

  it('disables on click', async () => {
    loadPushSnapshot
      .mockResolvedValueOnce({ status: 'enabled', endpoint: 'e' })
      .mockResolvedValueOnce({ status: 'disabled' });
    disablePush.mockResolvedValue(undefined);

    render(<NotificationsSettings />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Notifications' }));

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Notifications' })).toHaveAttribute('aria-checked', 'false'),
    );
    expect(disablePush).toHaveBeenCalledTimes(1);
  });

  it('inside the Android app, says calls ring through the app and checks nothing in the WebView', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 NerveAndroid/0.1.8',
    );
    loadPushSnapshot.mockResolvedValue({ status: 'unsupported', reason: 'no-push-manager' });

    render(<NotificationsSettings />);

    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(
      "Calls ring through the Nerve app. Open Call setup from the app icon's long-press menu.",
    );
    expect(screen.queryByText(/does not support push/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(loadPushSnapshot).not.toHaveBeenCalled();
  });

  it('inside the iOS app, points at the gear on the main screen', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 NerveiOS/0.1.0',
    );

    render(<NotificationsSettings />);

    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(
      "Calls ring through the Nerve app. Tap the gear on Nerve's main screen.",
    );
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(loadPushSnapshot).not.toHaveBeenCalled();
  });
});
