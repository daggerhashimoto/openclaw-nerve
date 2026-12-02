/** Tests for the incoming call sheet: states, actions, ringtone and vibration. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { IncomingCallSheet } from './IncomingCallSheet';
import { NATIVE_RING_EVENT, watchNativeRinging } from './nativeRing';
import type { IncomingCallView } from './useIncomingCalls';
import type { CallRequest } from './types';

const player = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), playing: false }));
const stopVibration = vi.hoisted(() => vi.fn());
const startRingVibration = vi.hoisted(() => vi.fn(() => stopVibration));

vi.mock('./tones', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tones')>()),
  createTonePlayer: vi.fn(() => player),
  startRingVibration,
}));

const REQUEST: CallRequest = {
  id: 'call_AbCdEf123456',
  agentId: 'linus',
  sessionKey: 'agent:linus:main',
  reason: 'The deploy is blocked on your go/no-go.',
  urgency: 'normal',
  createdAt: 1,
  // The ring window closes long after any test finishes; tests that need the deadline set their own.
  ringUntil: Date.now() + 10 * 60_000,
  state: 'ringing',
  updatedAt: 1,
};

function view(overrides: Partial<IncomingCallView> = {}, request: Partial<CallRequest> = {}): IncomingCallView {
  return { request: { ...REQUEST, ...request }, pending: null, notice: null, ...overrides };
}

function renderSheet(current: IncomingCallView) {
  const onAnswer = vi.fn();
  const onDecline = vi.fn();
  const utils = render(
    <IncomingCallSheet view={current} agentName="Linus" agentHue="#7aa2f7" onAnswer={onAnswer} onDecline={onDecline} />,
  );
  const rerender = (next: IncomingCallView) => utils.rerender(
    <IncomingCallSheet view={next} agentName="Linus" agentHue="#7aa2f7" onAnswer={onAnswer} onDecline={onDecline} />,
  );
  return { ...utils, rerender, onAnswer, onDecline };
}

describe('IncomingCallSheet', () => {
  beforeEach(() => {
    player.start.mockClear();
    player.stop.mockClear();
    startRingVibration.mockClear();
    stopVibration.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows who is calling and why, and rings', () => {
    renderSheet(view());
    expect(screen.getByRole('alertdialog', { name: 'Linus' })).toBeInTheDocument();
    expect(screen.getByTestId('incoming-call-reason')).toHaveTextContent('The deploy is blocked on your go/no-go.');
    expect(screen.getByTestId('incoming-call-status')).toHaveTextContent('Incoming call');
    expect(player.start).toHaveBeenCalledTimes(1);
    expect(startRingVibration).toHaveBeenCalledTimes(1);
  });

  it('answers and declines', () => {
    const { onAnswer, onDecline } = renderSheet(view());
    fireEvent.click(screen.getByRole('button', { name: 'Answer call from Linus' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline call from Linus' }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onDecline).toHaveBeenCalledTimes(1);
  });

  it('stops ringing the moment Answer is pending', () => {
    const { rerender } = renderSheet(view());
    rerender(view({ pending: 'answer' }));
    expect(player.stop).toHaveBeenCalledTimes(1);
    expect(stopVibration).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('incoming-call-status')).toHaveTextContent('Answering…');
    expect(screen.getByTestId('incoming-call-answer')).toBeDisabled();
    expect(screen.getByTestId('incoming-call-decline')).toBeDisabled();
  });

  it('stops ringing and drops the buttons when the call is missed or cancelled', () => {
    const { rerender } = renderSheet(view());
    rerender(view({ notice: 'Missed call' }, { state: 'missed' }));
    expect(player.stop).toHaveBeenCalledTimes(1);
    expect(stopVibration).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('incoming-call-sheet')).toHaveAttribute('data-state', 'ended');
    expect(screen.getByTestId('incoming-call-status')).toHaveTextContent('Missed call');
    expect(screen.queryByTestId('incoming-call-answer')).not.toBeInTheDocument();

    rerender(view({ notice: 'Call cancelled' }, { state: 'cancelled' }));
    expect(screen.getByTestId('incoming-call-status')).toHaveTextContent('Call cancelled');
    expect(player.start).toHaveBeenCalledTimes(1);
  });

  it('silences the ringer without declining', () => {
    const { onDecline } = renderSheet(view());
    fireEvent.click(screen.getByTestId('incoming-call-silence'));
    expect(player.stop).toHaveBeenCalledTimes(1);
    expect(onDecline).not.toHaveBeenCalled();
    expect(screen.getByTestId('incoming-call-answer')).toBeEnabled();
  });

  it('silences on Escape', () => {
    renderSheet(view());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(player.stop).toHaveBeenCalledTimes(1);
  });

  it('silences on the first Escape and lets the second reach handlers below it', () => {
    // Like the call screen: a bubble-phase Escape listener that ends an active call.
    const endCall = vi.fn();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') endCall();
    };
    window.addEventListener('keydown', onKeyDown);
    try {
      renderSheet(view());
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(player.stop).toHaveBeenCalledTimes(1);
      expect(endCall).not.toHaveBeenCalled();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(endCall).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', onKeyDown);
    }
  });

  it('does not take Escape while an answer is in flight or once the call is no longer ringing', () => {
    const endCall = vi.fn();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') endCall();
    };
    window.addEventListener('keydown', onKeyDown);
    try {
      const { rerender } = renderSheet(view({ pending: 'answer' }));
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(endCall).toHaveBeenCalledTimes(1);

      rerender(view({ notice: 'Missed call' }, { state: 'missed' }));
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(endCall).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('keydown', onKeyDown);
    }
  });

  it('silences on Escape even when another handler stops the event first', () => {
    // Like the app's global shortcuts: capture phase, stops propagation.
    const swallow = (event: KeyboardEvent) => event.stopPropagation();
    document.addEventListener('keydown', swallow, { capture: true });
    try {
      renderSheet(view());
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(player.stop).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', swallow, { capture: true });
    }
  });

  describe('focus moving into the sheet', () => {
    it('lets the element losing focus see its blur, so an inline rename commits', () => {
      const onBlur = vi.fn();
      const onFocusOut = vi.fn();
      document.addEventListener('focusout', onFocusOut);
      try {
        render(
          <>
            <input aria-label="Rename" onBlur={onBlur} />
            <IncomingCallSheet view={view()} agentName="Linus" agentHue="#7aa2f7" onAnswer={vi.fn()} onDecline={vi.fn()} />
          </>,
        );
        const rename = screen.getByLabelText('Rename');
        rename.focus();
        expect(document.activeElement).toBe(rename);

        // What a click on Answer, Decline or Silence does in Chrome.
        screen.getByTestId('incoming-call-answer').focus();
        expect(onBlur).toHaveBeenCalledTimes(1);
        expect(onFocusOut).toHaveBeenCalledTimes(1);

        rename.focus();
        screen.getByTestId('incoming-call-silence').focus();
        rename.focus();
        screen.getByTestId('incoming-call-decline').focus();
        expect(onBlur).toHaveBeenCalledTimes(3);
      } finally {
        document.removeEventListener('focusout', onFocusOut);
      }
    });

    it('hides focus moves from a modal dialog, but not from anything outside it', () => {
      // A document-level focus trap, like the one a modal dialog installs.
      const seen: Array<{ type: string; target: string }> = [];
      const trap = (event: FocusEvent) => {
        const target = event.target as HTMLElement;
        seen.push({ type: event.type, target: target.getAttribute('data-testid') ?? target.textContent ?? '' });
      };
      document.addEventListener('focusin', trap);
      document.addEventListener('focusout', trap);
      try {
        render(
          <>
            <button type="button">Outside</button>
            <div role="dialog" aria-modal="true" aria-label="Settings">
              <button type="button">Inside</button>
            </div>
            <IncomingCallSheet view={view()} agentName="Linus" agentHue="#7aa2f7" onAnswer={vi.fn()} onDecline={vi.fn()} />
          </>,
        );
        const answer = screen.getByTestId('incoming-call-answer');
        const decline = screen.getByTestId('incoming-call-decline');

        screen.getByText('Inside').focus();
        seen.length = 0;
        answer.focus();
        // Leaving the dialog for the sheet is hidden from the dialog's trap.
        expect(seen).toEqual([]);
        decline.focus();
        expect(seen).toEqual([]);

        screen.getByText('Outside').focus();
        seen.length = 0;
        answer.focus();
        // Leaving a plain element for the sheet is an ordinary focus move.
        expect(seen.map((entry) => entry.type)).toEqual(['focusout', 'focusin']);
      } finally {
        document.removeEventListener('focusin', trap);
        document.removeEventListener('focusout', trap);
      }
    });
  });

  describe('over an open modal dialog', () => {
    function focusReaches(dialogFirst: boolean) {
      const dialog = (
        <Dialog open>
          <DialogContent showCloseButton={false}>
            <DialogTitle>Unsaved edits</DialogTitle>
            <DialogDescription>Switch anyway?</DialogDescription>
            <button type="button">Stay</button>
          </DialogContent>
        </Dialog>
      );
      const sheet = (
        <IncomingCallSheet view={view()} agentName="Linus" agentHue="#7aa2f7" onAnswer={vi.fn()} onDecline={vi.fn()} />
      );
      render(dialogFirst ? <>{dialog}{sheet}</> : <>{sheet}{dialog}</>);

      const stay = screen.getByRole('button', { name: 'Stay' });
      stay.focus();
      expect(document.activeElement).toBe(stay);
      const answer = screen.getByTestId('incoming-call-answer');
      answer.focus();
      // The dialog's focus trap would pull focus back to its own button.
      expect(document.activeElement).toBe(answer);
      const decline = screen.getByTestId('incoming-call-decline');
      decline.focus();
      expect(document.activeElement).toBe(decline);
      // Focus can return to the dialog, which still traps everything else.
      stay.focus();
      expect(document.activeElement).toBe(stay);
    }

    it('lets keyboard focus reach Answer and Decline when the call rings over the dialog', () => {
      focusReaches(true);
    });

    it('lets keyboard focus reach Answer and Decline when the dialog opens over the call', () => {
      focusReaches(false);
    });

    it('still traps focus that moves anywhere else', () => {
      render(
        <>
          <button type="button">Outside</button>
          <Dialog open>
            <DialogContent showCloseButton={false}>
              <DialogTitle>Unsaved edits</DialogTitle>
              <DialogDescription>Switch anyway?</DialogDescription>
              <button type="button">Stay</button>
            </DialogContent>
          </Dialog>
          <IncomingCallSheet view={view()} agentName="Linus" agentHue="#7aa2f7" onAnswer={vi.fn()} onDecline={vi.fn()} />
        </>,
      );
      const stay = screen.getByRole('button', { name: 'Stay' });
      stay.focus();
      screen.getByText('Outside').focus();
      expect(document.activeElement).toBe(stay);
    });

    it('stays exposed to assistive technology when the dialog hides the rest of the page', () => {
      const ui = (dialogOpen: boolean) => (
        <>
          <IncomingCallSheet view={view()} agentName="Linus" agentHue="#7aa2f7" onAnswer={vi.fn()} onDecline={vi.fn()} />
          {dialogOpen ? (
            <Dialog open>
              <DialogContent showCloseButton={false}>
                <DialogTitle>Unsaved edits</DialogTitle>
                <DialogDescription>Switch anyway?</DialogDescription>
              </DialogContent>
            </Dialog>
          ) : null}
        </>
      );
      const { rerender } = render(ui(false));
      // The modal opens after the call is already ringing.
      rerender(ui(true));
      expect(screen.getByRole('dialog', { name: 'Unsaved edits' })).toBeInTheDocument();
      expect(screen.getByRole('alertdialog', { name: 'Linus' })).toBeInTheDocument();
      expect(screen.getByTestId('incoming-call-answer').closest('[aria-hidden="true"]')).toBeNull();
    });
  });

  describe('ring deadline', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops ringing at ringUntil without any update from the server', () => {
      vi.useFakeTimers({ now: 100_000 });
      renderSheet(view({}, { createdAt: 100_000, ringUntil: 145_000 }));
      expect(player.start).toHaveBeenCalledTimes(1);
      expect(player.stop).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(44_999);
      });
      expect(player.stop).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(player.stop).toHaveBeenCalledTimes(1);
      expect(stopVibration).toHaveBeenCalledTimes(1);
      // The server still decides how the call ended: the buttons stay until it says so.
      expect(screen.getByTestId('incoming-call-answer')).toBeEnabled();
    });

    it('still rings a call whose deadline has passed on a device clock that runs ahead', () => {
      // The server shows the call as ringing, so its window is open; the device clock is 10 s ahead.
      vi.useFakeTimers({ now: 100_000 });
      renderSheet(view({}, { createdAt: 45_000, ringUntil: 90_000 }));
      act(() => {
        vi.advanceTimersByTime(44_999);
      });
      expect(player.start).toHaveBeenCalledTimes(1);
      expect(player.stop).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(player.stop).toHaveBeenCalledTimes(1);
    });
  });

  it('marks a critical call', () => {
    renderSheet(view({}, { urgency: 'critical' }));
    expect(screen.getByTestId('incoming-call-status')).toHaveTextContent('Urgent call');
    expect(screen.getByText('Critical')).toBeInTheDocument();
  });

  it('stops ringing on unmount', () => {
    const { unmount } = renderSheet(view());
    unmount();
    expect(player.stop).toHaveBeenCalledTimes(1);
    expect(stopVibration).toHaveBeenCalledTimes(1);
  });

  describe('inside the Android app', () => {
    const APP_UA = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 NerveAndroid/0.1.3';
    const postMessage = vi.fn();
    const messages = () => postMessage.mock.calls.map(([data]) => JSON.parse(data as string) as Record<string, unknown>);
    const appSays = (on: boolean) => act(() => {
      window.dispatchEvent(new CustomEvent(NATIVE_RING_EVENT, { detail: { on } }));
    });

    beforeEach(() => {
      vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
      (window as unknown as { NerveAndroid?: unknown }).NerveAndroid = { postMessage };
      watchNativeRinging();
    });

    afterEach(() => {
      appSays(false);
      postMessage.mockClear();
      delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
      vi.restoreAllMocks();
    });

    it('asks the app at boot whether it rings for calls itself', () => {
      expect(messages()).toContainEqual({ type: 'native-ring-query' });
    });

    it('leaves the ringing to the app when it rings for calls, and keeps Answer and Decline', () => {
      appSays(true);
      const { onAnswer, onDecline } = renderSheet(view());
      expect(player.start).not.toHaveBeenCalled();
      expect(startRingVibration).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Answer call from Linus' }));
      fireEvent.click(screen.getByRole('button', { name: 'Decline call from Linus' }));
      expect(onAnswer).toHaveBeenCalledTimes(1);
      expect(onDecline).toHaveBeenCalledTimes(1);
    });

    it('rings when the app has not answered (an older app) or says it does not ring', () => {
      renderSheet(view()).unmount();
      expect(player.start).toHaveBeenCalledTimes(1);
      appSays(false);
      renderSheet(view());
      expect(player.start).toHaveBeenCalledTimes(2);
      expect(startRingVibration).toHaveBeenCalledTimes(2);
    });

    it('starts ringing when the app stops ringing for calls (unregistered on the setup screen)', () => {
      appSays(true);
      renderSheet(view());
      expect(player.start).not.toHaveBeenCalled();
      appSays(false);
      expect(player.start).toHaveBeenCalledTimes(1);
    });

    it("silences the app's ringtone on Silence, and once Answer or Decline is pending", () => {
      appSays(true);
      const { rerender } = renderSheet(view());
      expect(messages()).not.toContainEqual(expect.objectContaining({ type: 'ring-silence' }));
      fireEvent.click(screen.getByTestId('incoming-call-silence'));
      expect(messages()).toContainEqual({ type: 'ring-silence', id: REQUEST.id });

      postMessage.mockClear();
      rerender(view({ pending: 'answer' }, { id: 'call_Second' }));
      expect(messages()).toContainEqual({ type: 'ring-silence', id: 'call_Second' });
    });

    it("leaves the app's ringtone alone while the page rings itself", () => {
      renderSheet(view());
      fireEvent.click(screen.getByTestId('incoming-call-silence'));
      expect(messages()).not.toContainEqual(expect.objectContaining({ type: 'ring-silence' }));
    });
  });
});
