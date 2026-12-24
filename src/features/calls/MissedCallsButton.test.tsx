/** Tests for the missed calls badge and panel. */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MissedCallsButton } from './MissedCallsButton';
import type { CallRequest } from './types';

const NOW = Date.UTC(2026, 10, 28, 12);

function missed(id: string, overrides: Partial<CallRequest> = {}): CallRequest {
  return {
    id,
    agentId: 'linus',
    sessionKey: 'agent:linus:main',
    reason: `Reason for ${id}`,
    urgency: 'normal',
    createdAt: NOW - 5 * 60_000,
    ringUntil: NOW,
    state: 'missed',
    updatedAt: NOW,
    ...overrides,
  };
}

const describeAgent = (request: CallRequest) => ({ name: request.agentId === 'linus' ? 'Linus' : 'Tess', letters: 'X' });

function renderButton(list: CallRequest[], unseen: number) {
  const props = {
    onOpen: vi.fn(),
    onCallBack: vi.fn(),
    onDismiss: vi.fn(),
  };
  render(
    <MissedCallsButton missed={list} unseenMissed={unseen} describeAgent={describeAgent} now={() => NOW} {...props} />,
  );
  return props;
}

describe('MissedCallsButton', () => {
  it('renders nothing without missed calls', () => {
    renderButton([], 0);
    expect(screen.queryByTestId('missed-calls-button')).not.toBeInTheDocument();
  });

  it('badges unseen calls and marks them seen when opened', () => {
    const props = renderButton([missed('call_one1234567'), missed('call_two1234567', { agentId: 'tess', urgency: 'critical' })], 2);
    expect(screen.getByTestId('missed-calls-badge')).toHaveTextContent('2');
    expect(screen.getByRole('button', { name: 'Missed calls, 2 new' })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('missed-calls-button'));
    expect(props.onOpen).toHaveBeenCalledTimes(1);
    const panel = screen.getByTestId('missed-calls-panel');
    expect(panel).toHaveTextContent('Linus');
    expect(panel).toHaveTextContent('Reason for call_one1234567');
    expect(panel).toHaveTextContent('5 minutes ago');
    expect(panel).toHaveTextContent('critical');
  });

  it('calls back and dismisses', () => {
    const list = [missed('call_one1234567')];
    const props = renderButton(list, 0);
    fireEvent.click(screen.getByTestId('missed-calls-button'));
    expect(props.onOpen).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove missed call from Linus' }));
    expect(props.onDismiss).toHaveBeenCalledWith('call_one1234567');

    fireEvent.click(screen.getByTestId('missed-call-back'));
    expect(props.onCallBack).toHaveBeenCalledWith(list[0]);
    expect(screen.queryByTestId('missed-calls-panel')).not.toBeInTheDocument();
  });

  it('reports whether the panel is showing, and closes on Escape', () => {
    const onOpenChange = vi.fn();
    const { unmount } = render(
      <MissedCallsButton
        missed={[missed('call_one1234567')]}
        unseenMissed={0}
        describeAgent={describeAgent}
        now={() => NOW}
        onOpen={vi.fn()}
        onCallBack={vi.fn()}
        onDismiss={vi.fn()}
        onOpenChange={onOpenChange}
      />,
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByTestId('missed-calls-button'));
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('missed-calls-panel')).not.toBeInTheDocument();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByTestId('missed-calls-button'));
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});

describe('MissedCallsButton, list and keys', () => {
  it('closes on Escape, uses the key up and gives the focus back to its button', () => {
    render(<MissedCallsButton missed={[missed('call_one1234567')]} unseenMissed={0} describeAgent={describeAgent} onOpen={vi.fn()} onCallBack={vi.fn()} onDismiss={vi.fn()} now={() => NOW} />);
    const button = screen.getByTestId('missed-calls-button');
    fireEvent.click(button);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { document.body.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(screen.queryByTestId('missed-calls-panel')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('stays closed when a new missed call arrives after the list was emptied', () => {
    const props = {
      onOpen: vi.fn(),
      onCallBack: vi.fn(),
      onDismiss: vi.fn(),
    };
    const ui = (list: CallRequest[], unseen: number) => (
      <MissedCallsButton missed={list} unseenMissed={unseen} describeAgent={describeAgent} now={() => NOW} {...props} />
    );
    const { rerender } = render(ui([missed('call_one1234567')], 1));
    fireEvent.click(screen.getByTestId('missed-calls-button'));
    expect(props.onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('missed-calls-button')).toHaveAttribute('aria-expanded', 'true');

    rerender(ui([], 0));
    expect(screen.queryByTestId('missed-calls-button')).not.toBeInTheDocument();

    rerender(ui([missed('call_two1234567')], 1));
    expect(screen.getByTestId('missed-calls-button')).toHaveAttribute('aria-expanded', 'false');
    expect(props.onOpen).toHaveBeenCalledTimes(1);
  });
});
