import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationsRow } from './NotificationsRow';

function renderRow(props: Partial<React.ComponentProps<typeof NotificationsRow>> = {}) {
  const handlers = { onEnable: vi.fn(), onDisable: vi.fn(), onTest: vi.fn() };
  render(<NotificationsRow snapshot={{ status: 'disabled' }} {...handlers} {...props} />);
  return handlers;
}

describe('NotificationsRow', () => {
  it('shows a neutral checking state before the first result and offers no switch', () => {
    renderRow({ snapshot: null });

    expect(screen.getByText('Checking this device.')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('disabled: an off switch whose click is the only thing that enables notifications', async () => {
    const { onEnable, onDisable } = renderRow({ snapshot: { status: 'disabled' } });

    const toggle = screen.getByRole('switch', { name: 'Notifications' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // First paint asked for nothing.
    expect(onEnable).not.toHaveBeenCalled();

    await userEvent.click(toggle);

    expect(onEnable).toHaveBeenCalledTimes(1);
    expect(onDisable).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /send a test/i })).not.toBeInTheDocument();
  });

  it('enabled: an on switch that disables, and a test button', async () => {
    const { onEnable, onDisable, onTest } = renderRow({
      snapshot: { status: 'enabled', endpoint: 'https://fcm.googleapis.com/x' },
    });

    const toggle = screen.getByRole('switch', { name: 'Notifications' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(screen.getByRole('button', { name: 'Send a test notification' }));
    expect(onTest).toHaveBeenCalledTimes(1);

    await userEvent.click(toggle);
    expect(onDisable).toHaveBeenCalledTimes(1);
    expect(onEnable).not.toHaveBeenCalled();
  });

  it('locks the controls while a request is in flight', () => {
    renderRow({ snapshot: { status: 'enabled', endpoint: 'e' }, busy: 'test' });

    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send a test notification' })).toHaveAttribute('aria-busy', 'true');
  });

  it('denied: explains how to unblock and offers no switch', () => {
    renderRow({ snapshot: { status: 'denied' } });

    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/your browser blocks them/i);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('iOS in a browser tab: Add to Home Screen guidance', () => {
    renderRow({ snapshot: { status: 'ios-needs-install' } });

    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/Add to Home Screen/);
    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/open Nerve from there/i);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('unsupported: says why', () => {
    const { rerender } = render(
      <NotificationsRow
        snapshot={{ status: 'unsupported', reason: 'insecure-context' }}
        onEnable={vi.fn()}
        onDisable={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/HTTPS/);

    rerender(
      <NotificationsRow
        snapshot={{ status: 'unsupported', reason: 'no-push-manager' }}
        onEnable={vi.fn()}
        onDisable={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/cannot show push/i);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('unconfigured server: no switch', () => {
    renderRow({ snapshot: { status: 'unconfigured' } });

    expect(screen.getByTestId('push-notifications-description')).toHaveTextContent(/not set up on this server/i);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('announces results and failures', () => {
    renderRow({
      snapshot: { status: 'enabled', endpoint: 'e' },
      notice: { tone: 'error', text: 'Could not reach the server.' },
    });

    expect(screen.getByRole('status')).toHaveTextContent('Could not reach the server.');
  });
});
