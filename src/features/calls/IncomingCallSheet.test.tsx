/** Tests for the incoming call sheet: states, actions, ringtone and vibration. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { IncomingCallSheet } from './IncomingCallSheet';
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
  ringUntil: 45_001,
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
});
