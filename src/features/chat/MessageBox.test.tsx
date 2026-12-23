import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RunClock } from './components/RunClock';
import { MessageBox } from './MessageBox';
import type { Intervention } from './useIntervention';

vi.mock('./InputBar', () => ({ InputBar: ({ agentName }: { agentName: string }) => <div>Field for {agentName}</div> }));

const canStop = { rows: [], canStop: true, actions: () => [], act: vi.fn(), refresh: vi.fn(), hideNotice: vi.fn(), steered: new Set<string>() } satisfies Intervention;

describe('MessageBox', () => {
  it('stops the reply on screen, with its clock beside it', () => {
    const onAbort = vi.fn();
    render(
      <RunClock start={Date.now() - 65_000} visible>
        <MessageBox agentName="Ada" onSend={vi.fn()} onAbort={onAbort} isGenerating intervention={canStop} />
      </RunClock>,
    );
    expect(screen.getByText('1:05')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop this reply' }));
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('offers no Stop while nothing runs or the gateway does not allow it', () => {
    const { rerender } = render(<MessageBox agentName="Ada" onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false} intervention={canStop} />);
    expect(screen.queryByRole('button', { name: 'Stop this reply' })).toBeNull();
    rerender(<MessageBox agentName="Ada" onSend={vi.fn()} onAbort={vi.fn()} isGenerating intervention={{ ...canStop, canStop: false }} />);
    expect(screen.queryByRole('button', { name: 'Stop this reply' })).toBeNull();
  });

  it('stands the agent’s questions above the field', () => {
    render(<MessageBox agentName="Ada" onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false} questionDock={<p>Which one?</p>} />);
    expect(screen.getByText('Which one?').compareDocumentPosition(screen.getByText('Field for Ada')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
