/** Tests for the button with the number of commands that run in the background of a chat. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessList } from './ProcessList';

const row = (name: string, status = 'running') => ({ name, status, processId: `p-${name}`, instanceId: `i-${name}`, canStop: true });

function targetWith(processes: () => unknown, over: { key?: string; revision?: string } = {}) {
  const rpc = vi.fn(async () => ({ sessionId: 'physical', processes: processes(), truncated: false }));
  return { rpc, target: { key: 'chat', sessionId: 'physical', canStop: true, revision: '1', current: () => true, rpc, ...over } as never };
}

const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('ProcessList', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('is there only while something runs, with the number of what runs', async () => {
    let rows = [row('build'), row('watch'), row('lint', 'completed')];
    const { target, rpc } = targetWith(() => rows);
    render(<ProcessList target={target} />);
    expect(screen.queryByRole('button')).toBeNull();
    await later(600);
    expect(screen.getByRole('button', { name: '2 background processes' })).toHaveTextContent('2');

    rows = [row('build', 'completed'), row('watch'), row('lint', 'completed')];
    await later(20_600);
    expect(screen.getByRole('button', { name: '1 background process' })).toBeInTheDocument();

    rows = [];
    await later(20_600);
    expect(screen.queryByRole('button')).toBeNull();
    // Nothing runs any more, so nothing is asked any more
    const asked = rpc.mock.calls.length;
    await later(120_000);
    expect(rpc.mock.calls.length).toBeLessThanOrEqual(asked + 1);
  });

  it('looks again when the run went on, once however many calls came', async () => {
    let rows: unknown[] = [];
    const { target, rpc } = targetWith(() => rows);
    const { rerender } = render(<ProcessList target={target} moment="0" />);
    await later(600);
    expect(rpc).toHaveBeenCalledTimes(1);
    rows = [row('serve')];
    for (const moment of ['1', '2', '3']) rerender(<ProcessList target={target} moment={moment} />);
    await later(600);
    expect(screen.getByRole('button', { name: '1 background process' })).toBeInTheDocument();
    expect(rpc.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('does not show the number of another chat, and closes when access changes', async () => {
    const one = targetWith(() => [row('serve')]);
    const { rerender } = render(<ProcessList target={one.target} />);
    await later(600);
    fireEvent.click(screen.getByRole('button', { name: '1 background process' }));
    await later(1);
    expect(screen.getByRole('dialog')).toHaveTextContent('p-serve, running');
    rerender(<ProcessList target={targetWith(() => [row('serve')], { revision: '2' }).target} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<ProcessList target={targetWith(() => [], { key: 'other', revision: '3' }).target} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says nothing when a read nobody asked for fails', async () => {
    const { target, rpc } = targetWith(() => { throw new Error('gone'); });
    render(<ProcessList target={target} />);
    await later(600);
    expect(rpc).toHaveBeenCalled();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
