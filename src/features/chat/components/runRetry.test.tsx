/** Each place that shows a run's stage says the gateway's sentence while a model provider fails. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RunClock } from './RunClock';
import type { TranscriptRun } from '../transcript/run';
import { Transcript } from '../transcript/Transcript';
import { RetryTurn } from './RetryTurn';

const NOW = 1_797_959_346_000;
const retry = { message: 'Provider temporarily unavailable. Retrying in 15s (5/8).', retryAt: NOW + 15_000 };
const visible = () => screen.getByRole('listitem').querySelector('.step-words [aria-hidden="true"]')?.textContent;
const asked = { msgId: 'h-1', role: 'user' as const, html: '', rawText: 'go', timestamp: new Date(NOW - 60_000) };
const running = (more: Partial<TranscriptRun> = {}) => (
  <Transcript messages={[asked]} env={{ agentName: 'Ada' }}
    run={{ startedAt: NOW - 60_000, stage: 'thinking', stream: { html: '' }, text: '', activityLog: [], lastEventAt: NOW, ...more }} />
);

describe('while a model provider fails', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const under = (ui: React.ReactNode) => <RunClock start={NOW - 60_000} visible>{ui}</RunClock>;

  it('counts down under the message in place of "Thinking", and says it once to a screen reader', () => {
    render(under(running({ retry })));
    expect(screen.queryByText('Thinking')).toBeNull();
    expect(screen.getByText(retry.message, { selector: '.sr-only' })).toBeInTheDocument();
    pass(5_000);
    expect(visible()).toBe('Provider temporarily unavailable. Retrying in 10s (5/8).');
    pass(20_000);
    expect(visible()).toBe('Provider temporarily unavailable. Retrying now (5/8).');
    expect(screen.getByText(retry.message, { selector: '.sr-only' })).toBeInTheDocument();
  });

  it('says how long the model has been silent, but not while a wait is still counting', () => {
    const { rerender } = render(under(running()));
    expect(screen.queryByText(/Still working/)).toBeNull();
    pass(35_000);
    expect(screen.getByText(/Still working, last update/)).toHaveTextContent('Still working, last update 35s ago');
    const late = { message: 'Retrying in 60s.', retryAt: NOW + 60_000 };
    rerender(under(running({ retry: late })));
    expect(screen.queryByText(/Still working/)).toBeNull();
    pass(60_000);
    expect(screen.getByText(/Still working/)).toHaveTextContent('35s ago');
  });

  it('says the wait above words that wait for another try, and notices a model that stops mid-sentence', () => {
    const { rerender } = render(under(running({ retry, stage: 'streaming', text: 'Half a sen' })));
    expect(visible()).toBe(retry.message);
    rerender(under(running({ stage: 'streaming', text: 'Half a sen' })));
    expect(screen.queryByRole('listitem')).toBeNull();
    pass(40_000);
    expect(screen.getByText(/Still working/)).toHaveTextContent('40s ago');
  });
});

describe('RetryTurn', () => {
  it('says which file is gone, then sends what is left only on a second click', async () => {
    const send = vi.fn(async (withoutMissing?: boolean) => (withoutMissing ? { ok: true as const } : { ok: false as const, missing: ['report.pdf'], rest: true }));
    render(<RetryTurn turn={{ sessionKey: 'agent:ada:main', key: 'k', send }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing was sent: report.pdf is no longer available.');
    fireEvent.click(screen.getByRole('button', { name: 'Send without it' }));
    await waitFor(() => expect(send).toHaveBeenLastCalledWith(true));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('offers nothing to send when the message was only the files', async () => {
    render(<RetryTurn turn={{ sessionKey: 'agent:ada:main', key: 'k', send: async () => ({ ok: false, missing: ['a.png', 'b.png'], rest: false }) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing was sent: a.png, b.png are no longer available. Attach them to a new message.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows why the gateway refused and can be pressed again', async () => {
    const send = vi.fn(async () => ({ ok: false as const, error: 'agent is busy' }));
    render(<RetryTurn turn={{ sessionKey: 'agent:ada:main', key: 'k', send }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Not sent: agent is busy');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });
});
