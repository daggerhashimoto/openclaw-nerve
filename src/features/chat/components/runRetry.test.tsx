/** Each place that shows a run's stage says the gateway's sentence while a model provider fails. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RunClock } from './RunClock';
import { ProcessingIndicator } from './ProcessingIndicator';
import { StreamingMessage } from './StreamingMessage';
import { RetryTurn } from './RetryTurn';

const NOW = 1_797_959_346_000;
const retry = { message: 'Provider temporarily unavailable. Retrying in 15s (5/8).', retryAt: NOW + 15_000 };
const visible = () => document.querySelector('[aria-hidden="true"]:not(.pane):not(.pane *)')?.textContent;

describe('while a model provider fails', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const under = (ui: React.ReactNode) => <RunClock start={NOW - 60_000} visible>{ui}</RunClock>;

  it('counts down under the message in place of "Thinking", and says it once to a screen reader', () => {
    render(under(<ProcessingIndicator stage="thinking" lastEventTimestamp={NOW} retry={retry} />));
    expect(screen.queryByText('Thinking')).toBeNull();
    expect(screen.getByText(retry.message, { selector: '.sr-only' })).toBeInTheDocument();
    pass(5_000);
    expect(visible()).toBe('Provider temporarily unavailable. Retrying in 10s (5/8).');
    pass(20_000);
    expect(visible()).toBe('Provider temporarily unavailable. Retrying now (5/8).');
    expect(screen.getByText(retry.message, { selector: '.sr-only' })).toBeInTheDocument();
  });

  it('says how long the model has been silent, but not while a wait is still counting', () => {
    const { rerender } = render(under(<ProcessingIndicator stage="thinking" lastEventTimestamp={NOW} />));
    expect(screen.queryByText(/Still working/)).toBeNull();
    pass(35_000);
    expect(screen.getByText(/Still working, last update/)).toHaveTextContent('Still working, last update 35s ago');
    const late = { message: 'Retrying in 60s.', retryAt: NOW + 60_000 };
    rerender(under(<ProcessingIndicator stage="thinking" lastEventTimestamp={NOW} retry={late} />));
    expect(screen.queryByText(/Still working/)).toBeNull();
    pass(60_000);
    expect(screen.getByText(/Still working/)).toHaveTextContent('35s ago');
  });

  it('does not say "Writing" over words that wait for another try, and notices a model that stops mid-sentence', () => {
    const { rerender } = render(under(<StreamingMessage html="<p>Half a sen</p>" lastEventTimestamp={NOW} retry={retry} />));
    expect(screen.queryByText('Writing')).toBeNull();
    expect(visible()).toBe(retry.message);
    rerender(under(<StreamingMessage html="<p>Half a sen</p>" lastEventTimestamp={NOW} />));
    expect(screen.getByText('Writing')).toBeInTheDocument();
    pass(40_000);
    expect(screen.getByText(/Still working/)).toHaveTextContent('40s ago');
  });
});

describe('RetryTurn', () => {
  it('says which file is gone, then sends what is left only on a second click', async () => {
    const send = vi.fn(async (withoutMissing?: boolean) => (withoutMissing ? { ok: true as const } : { ok: false as const, missing: ['report.pdf'], rest: true }));
    render(<RetryTurn turn={{ key: 'k', send }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing was sent: report.pdf is no longer available.');
    fireEvent.click(screen.getByRole('button', { name: 'Send without it' }));
    await waitFor(() => expect(send).toHaveBeenLastCalledWith(true));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('offers nothing to send when the message was only the files', async () => {
    render(<RetryTurn turn={{ key: 'k', send: async () => ({ ok: false, missing: ['a.png', 'b.png'], rest: false }) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing was sent: a.png, b.png are no longer available. Attach them to a new message.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows why the gateway refused and can be pressed again', async () => {
    const send = vi.fn(async () => ({ ok: false as const, error: 'agent is busy' }));
    render(<RetryTurn turn={{ key: 'k', send }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Not sent: agent is busy');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });
});
