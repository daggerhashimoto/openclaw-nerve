import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionMessages } from './ConnectionMessages';

function renderMessages(props: Partial<ComponentProps<typeof ConnectionMessages>> = {}) {
  return render(
    <ConnectionMessages
      online
      reconnecting={false}
      attempt={0}
      restarting={false}
      notice={null}
      onDismissNotice={vi.fn()}
      {...props}
    />,
  );
}
const lamp = () => document.querySelector('.lamp')?.getAttribute('data-state');

describe('ConnectionMessages', () => {
  it('says nothing while all is well', () => {
    const { container } = renderMessages();
    expect(container).toBeEmptyDOMElement();
  });

  it('says that the browser is offline before anything else, except where the view says it', () => {
    const { unmount, container } = renderMessages({ online: false, reconnecting: true, restarting: true });
    expect(screen.getByRole('status')).toHaveTextContent('Offline. The gateway is unreachable and messages will not send.');
    expect(container.children).toHaveLength(1);
    expect(lamp()).toBe('error');
    unmount();
    expect(renderMessages({ online: false, saysOffline: true, reconnecting: true }).container).toBeEmptyDOMElement();
  });

  it('counts the tries to reconnect from the second one on', () => {
    const { rerender } = renderMessages({ reconnecting: true, attempt: 1 });
    expect(screen.getByRole('status')).toHaveTextContent(/^Signal lost\. Reconnecting\.$/);
    rerender(<ConnectionMessages online reconnecting attempt={2} restarting={false} notice={null} onDismissNotice={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Signal lost. Reconnecting, attempt 2.');
  });

  it('shows a restart in blue in place of the lost signal', () => {
    renderMessages({ restarting: true, reconnecting: true });
    expect(screen.getByRole('status')).toHaveTextContent('Gateway restarting…');
    expect(lamp()).toBe('live');
  });

  it('closes the result of a restart when it is pressed', () => {
    const onDismissNotice = vi.fn();
    const { rerender } = renderMessages({ notice: { ok: true, message: 'Gateway restarted.' }, onDismissNotice });
    expect(lamp()).toBe('off');
    fireEvent.click(screen.getByRole('button', { name: 'Gateway restarted.' }));
    expect(onDismissNotice).toHaveBeenCalledOnce();
    rerender(<ConnectionMessages online reconnecting={false} attempt={0} restarting={false} notice={{ ok: false, message: 'No answer.' }} onDismissNotice={onDismissNotice} />);
    expect(lamp()).toBe('error');
  });
});
