import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { ConnectionSettings } from './ConnectionSettings';


function renderSettings(props: Partial<ComponentProps<typeof ConnectionSettings>> = {}) {
  const base: ComponentProps<typeof ConnectionSettings> = {
    url: 'ws://127.0.0.1:18789',
    token: '',
    onUrlChange: vi.fn(),
    onTokenChange: vi.fn(),
    onReconnect: vi.fn(),
    connectionState: 'connected',
  };
  return render(<ConnectionSettings {...base} {...props} />);
}

describe('ConnectionSettings Reconnect button', () => {
  // A new URL or token typed here is applied by Reconnect, also while the socket keeps retrying the old one.
  it.each(['connected', 'disconnected', 'reconnecting'] as const)('can be pressed while %s', (connectionState) => {
    const onReconnect = vi.fn();
    renderSettings({ connectionState, onReconnect });

    const button = screen.getByRole('button', { name: 'Reconnect' });
    expect(button).toBeEnabled();
    fireEvent.click(button);

    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('waits while a connect is in flight', () => {
    renderSettings({ connectionState: 'connecting' });

    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeDisabled();
  });

  it('keeps the Reconnect label visible on mobile with an explicit aria-label', () => {
    renderSettings();

    const button = screen.getByRole('button', { name: 'Reconnect' });
    expect(button).toHaveAttribute('aria-label', 'Reconnect');
    const label = button.querySelector('span');
    expect(label).toHaveTextContent('Reconnect');
    expect(label?.className ?? '').not.toContain('hidden');
  });
});
