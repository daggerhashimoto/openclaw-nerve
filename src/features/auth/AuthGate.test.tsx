import '@testing-library/jest-dom';
import { StrictMode, useContext, useEffect, useRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './LoginPage';

describe('LoginPage focus restoration', () => {
  it('only offers token guidance for servers configured for token sign-in', () => {
    const props = { onLogin: vi.fn(), error: '' };
    const { rerender } = render(<LoginPage {...props} />);
    expect(screen.queryByText(/gateway token/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveClass('min-h-[44px]');
    rerender(<LoginPage {...props} usesGatewayToken />);
    expect(screen.getByLabelText('Gateway token')).toHaveAttribute('type', 'password');
    expect(screen.getByText(/use the gateway token/i)).toBeInTheDocument();
  });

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

describe('AuthGate startup', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(async () => {
    await vi.dynamicImportSettled();
    globalThis.fetch = originalFetch;
    vi.doUnmock('./AuthenticatedApp');
    vi.restoreAllMocks();
  });

  it('shows a retryable server-unreachable error screen instead of trapping on LoginPage', async () => {
    const evaluateApp = vi.fn(() => ({ default: () => null }));
    vi.doMock('./AuthenticatedApp', evaluateApp);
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
    expect(vi.mocked(globalThis.fetch).mock.calls.map(([url]) => url)).toEqual(['/api/auth/status', '/api/auth/status']);
    expect(evaluateApp).not.toHaveBeenCalled();
  });

  it('starts settings after authentication and hands the one request to the lazy app', async () => {
    let authenticate!: (response: Response) => void;
    let loadApp!: () => void;
    const status = new Promise<Response>(resolve => { authenticate = resolve; });
    const chunk = new Promise<void>(resolve => { loadApp = resolve; });
    const consumed = vi.fn();
    globalThis.fetch = vi.fn().mockReturnValueOnce(status)
      .mockImplementation(async () => new Response(JSON.stringify({ wsUrl: 'ws://official' })));
    const { InitialConnectDefaults } = await import('./connectDefaults');
    vi.doMock('./AuthenticatedApp', async () => {
      await chunk;
      function AppProbe() {
        const take = useContext(InitialConnectDefaults);
        const started = useRef(false);
        useEffect(() => {
          if (started.current) return;
          started.current = true;
          void take().then(consumed);
        }, [take]);
        return null;
      }
      return { default: AppProbe };
    });
    const { AuthGate } = await import('./AuthGate');
    const gate = <StrictMode><AuthGate /></StrictMode>;
    const view = render(gate);
    const requests = () => vi.mocked(globalThis.fetch).mock.calls.map(([url]) => url);
    expect(requests()).toEqual(['/api/auth/status']);
    await act(async () => authenticate(new Response(JSON.stringify({ authEnabled: true, authenticated: true }))));
    expect(requests()).toEqual(['/api/auth/status', '/api/connect-defaults']);
    expect(screen.getByLabelText('Loading')).toHaveAttribute('aria-busy', 'true');
    expect(consumed).not.toHaveBeenCalled();
    await act(async () => loadApp());
    await waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith({
      defaults: { wsUrl: 'ws://official' }, timedOut: false,
    }));
    expect(requests()).toHaveLength(2);
    view.unmount();
    render(gate);
    await waitFor(() => expect(consumed).toHaveBeenCalledTimes(2));
    expect(requests()).toEqual(['/api/auth/status', '/api/connect-defaults', '/api/connect-defaults']);
  });

  it('presents a reload action when the signed-in app fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ authEnabled: false })));
    vi.doMock('./AuthenticatedApp', () => { throw new Error('chunk unavailable'); });
    const { ErrorBoundary } = await import('@/components/ErrorBoundary');
    const { AuthGate } = await import('./AuthGate');
    render(<ErrorBoundary><AuthGate /></ErrorBoundary>);
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).not.toBeInTheDocument();
  });
});
