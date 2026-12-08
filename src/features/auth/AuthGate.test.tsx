import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './LoginPage';

vi.mock('./AuthenticatedApp', () => ({
  default: () => <div data-testid="authenticated-app" />,
}));

describe('LoginPage focus restoration', () => {
  it('restores focus to the password input after a failed login attempt', async () => {
    let resolveLogin: (() => void) | null = null;
    const onLogin = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveLogin = resolve;
      }),
    );

    const { rerender } = render(<LoginPage onLogin={onLogin} error="" />);
    const input = screen.getByLabelText('Password');
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: 'wrong-pass' } });
    fireEvent.submit(input.closest('form')!);

    expect(input).toBeDisabled();
    (document.activeElement as HTMLElement | null)?.blur();

    await act(async () => {
      resolveLogin?.();
    });

    rerender(<LoginPage onLogin={onLogin} error="Invalid password" />);
    expect(input).toBeEnabled();
    expect(input).toHaveFocus();
  });
});

describe('AuthGate boot network error', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows a retryable server-unreachable error screen instead of trapping on LoginPage', async () => {
    let attempt = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify({ authEnabled: true, authenticated: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { AuthGate } = await import('./AuthGate');
    render(<AuthGate />);

    expect(await screen.findByText(/Unable to reach the Nerve server/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Password')).toBeInTheDocument();
    });
  });
});
