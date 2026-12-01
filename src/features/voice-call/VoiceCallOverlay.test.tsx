/** Tests for the call screen's phone feel: ringback, "picked up", incoming calls. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { initialVoiceCallState, type VoiceCallState } from './callMachine';
import type { UseVoiceCallResult, VoiceCallTarget } from './useVoiceCall';

const hookState = vi.hoisted(() => ({ current: null as unknown as UseVoiceCallResult }));
const ringback = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), playing: false }));
const playToneOnce = vi.hoisted(() => vi.fn());

vi.mock('./useVoiceCall', () => ({
  useVoiceCall: () => hookState.current,
}));

vi.mock('@/features/calls/tones', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/calls/tones')>()),
  createTonePlayer: vi.fn(() => ringback),
  playToneOnce,
}));

const { VoiceCallOverlay } = await import('./VoiceCallOverlay');
const { IncomingCallSheet } = await import('@/features/calls/IncomingCallSheet');
const { PICKED_UP_MS, statusLabel } = await import('./callStatus');

const TARGET: VoiceCallTarget = { sessionKey: 'agent:linus:main', agentId: 'linus', agentName: 'Linus', agentHue: '#7aa2f7' };

function setState(state: Partial<VoiceCallState>) {
  hookState.current = {
    state: { ...initialVoiceCallState, ...state },
    audioBlocked: false,
    start: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    toggleMute: vi.fn(),
    resumeAudio: vi.fn(async () => undefined),
  };
}

describe('VoiceCallOverlay call feel', () => {
  beforeEach(() => {
    // jsdom has no layout, so no scrollIntoView.
    Element.prototype.scrollIntoView = vi.fn();
    ringback.start.mockClear();
    ringback.stop.mockClear();
    playToneOnce.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rings back while an outgoing call connects, then shows "picked up"', () => {
    vi.useFakeTimers({ now: 10_000 });
    setState({ phase: 'requesting-mic' });
    const { rerender } = render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(ringback.start).not.toHaveBeenCalled();

    setState({ phase: 'creating' });
    rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(ringback.start).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Calling…');

    setState({ phase: 'connecting' });
    rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Ringing…');
    expect(ringback.start).toHaveBeenCalledTimes(1);

    setState({ phase: 'connected', startedAt: 10_000 });
    rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(ringback.stop).toHaveBeenCalledTimes(1);
    expect(playToneOnce).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('voice-call-picked-up')).toHaveTextContent('Linus picked up');
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Linus picked up');

    act(() => {
      vi.advanceTimersByTime(PICKED_UP_MS);
    });
    expect(screen.queryByTestId('voice-call-picked-up')).not.toBeInTheDocument();
    expect(screen.getByText('Listening — say hello to Linus.')).toBeInTheDocument();
  });

  it('stops the ringback when the call fails', () => {
    setState({ phase: 'connecting' });
    const { rerender } = render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(ringback.start).toHaveBeenCalledTimes(1);
    setState({ phase: 'error', error: { code: 'connection_failed', message: 'nope' } });
    rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(ringback.stop).toHaveBeenCalledTimes(1);
  });

  it('pads the full-screen call sheet inside the landscape safe areas', () => {
    setState({ phase: 'connecting' });
    render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);

    const sheet = screen.getByTestId('voice-call-overlay').firstElementChild;
    expect(sheet?.className).toContain('pl-safe');
    expect(sheet?.className).toContain('pr-safe');
    expect(sheet?.className).toContain('pt-safe');
  });

  it('silences a ringing incoming call on the first Escape and ends the active call on the second', () => {
    setState({ phase: 'connected', startedAt: Date.now() });
    render(
      <>
        <VoiceCallOverlay target={TARGET} onClose={vi.fn()} />
        <IncomingCallSheet
          view={{
            request: {
              id: 'call_AbCdEf123456',
              agentId: 'tess',
              sessionKey: 'agent:tess:main',
              reason: 'Need a decision',
              urgency: 'normal',
              createdAt: Date.now(),
              ringUntil: Date.now() + 45_000,
              state: 'ringing',
              updatedAt: Date.now(),
            },
            pending: null,
            notice: null,
          }}
          agentName="Tess"
          agentHue="#e0af68"
          onAnswer={vi.fn()}
          onDecline={vi.fn()}
        />
      </>,
    );
    const { end } = hookState.current;
    expect(ringback.start).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(ringback.stop).toHaveBeenCalledTimes(1);
    expect(end).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('skips ringback and "picked up" for an answered agent call', () => {
    const incoming: VoiceCallTarget = { ...TARGET, direction: 'incoming', openingContext: 'why', callRequestId: 'call_x12345678' };
    setState({ phase: 'connecting' });
    const { rerender } = render(<VoiceCallOverlay target={incoming} onClose={vi.fn()} />);
    expect(ringback.start).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Connecting…');

    setState({ phase: 'connected', startedAt: Date.now() });
    rerender(<VoiceCallOverlay target={incoming} onClose={vi.fn()} />);
    expect(playToneOnce).not.toHaveBeenCalled();
    expect(screen.queryByTestId('voice-call-picked-up')).not.toBeInTheDocument();
    expect(screen.getByText('Linus is on the line…')).toBeInTheDocument();
  });
});

describe('statusLabel', () => {
  it('shows no speaker control in a browser', () => {
    setState({ phase: 'connected', startedAt: Date.now() });
    render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
    expect(screen.queryByTestId('voice-call-speaker')).not.toBeInTheDocument();
  });

  it('inside the Android app, starts on the earpiece and switches to the speaker on request', () => {
    const postMessage = vi.fn();
    (window as unknown as { NerveAndroid?: unknown }).NerveAndroid = { postMessage };
    try {
      setState({ phase: 'connected', startedAt: Date.now() });
      render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      const speaker = screen.getByTestId('voice-call-speaker');
      expect(speaker).toHaveAttribute('aria-pressed', 'false');
      expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'audio-route-query' }));

      act(() => { speaker.click(); });
      expect(postMessage).toHaveBeenLastCalledWith(JSON.stringify({ type: 'audio-route', speaker: true }));
      expect(speaker).toHaveAttribute('aria-pressed', 'true');

      // The app reports the route it applied (for example, back to a headset or the earpiece).
      act(() => {
        window.dispatchEvent(new CustomEvent('nerve-android:audio-route', { detail: { speaker: false } }));
      });
      expect(speaker).toHaveAttribute('aria-pressed', 'false');
    } finally {
      delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    }
  });

  it('inside the Android app, reports the call as active only while it holds the microphone', () => {
    const postMessage = vi.fn();
    (window as unknown as { NerveAndroid?: unknown }).NerveAndroid = { postMessage };
    const sent = () => postMessage.mock.calls.map(([message]) => JSON.parse(message as string))
      .filter((message) => message.type === 'call-active')
      .map((message) => message.active);
    try {
      setState({ phase: 'requesting-mic' });
      const { rerender, unmount } = render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      // Asking for the microphone is not yet a call (a denied mic must not flash one).
      expect(sent()).toEqual([]);

      setState({ phase: 'creating' });
      rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      expect(sent()).toEqual([true]);

      setState({ phase: 'connected', startedAt: Date.now() });
      rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      expect(sent()).toEqual([true]);

      // Ending releases the microphone at once; the app ends its call without waiting for the close.
      setState({ phase: 'ending' });
      rerender(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      expect(sent()).toEqual([true, false]);
      unmount();
      expect(sent()).toEqual([true, false]);
    } finally {
      delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    }
  });

  it('inside the Android app, ends the app call when the call screen closes mid-call', () => {
    const postMessage = vi.fn();
    (window as unknown as { NerveAndroid?: unknown }).NerveAndroid = { postMessage };
    try {
      setState({ phase: 'connected', startedAt: Date.now() });
      const { unmount } = render(<VoiceCallOverlay target={TARGET} onClose={vi.fn()} />);
      expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'call-active', active: true }));
      unmount();
      expect(postMessage).toHaveBeenLastCalledWith(JSON.stringify({ type: 'call-active', active: false }));
    } finally {
      delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    }
  });

  it('words each phase for both directions', () => {
    const base = { agentWorking: false, muted: false, agentName: 'Linus' };
    expect(statusLabel('creating', base)).toBe('Calling…');
    expect(statusLabel('connecting', base)).toBe('Ringing…');
    expect(statusLabel('connecting', { ...base, incoming: true })).toBe('Connecting…');
    expect(statusLabel('connected', { ...base, pickedUp: true })).toBe('Linus picked up');
    expect(statusLabel('connected', { ...base, agentWorking: true })).toBe('Agent is working…');
    expect(statusLabel('connected', { ...base, muted: true })).toBe('Connected — microphone muted');
  });
});
