import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostReadout } from './HostReadout';
import type { SystemResourcesState } from './systemResourcesStore';
import type { ResourcesSummary } from './types';

let state: SystemResourcesState;
const readerArgs: Array<[boolean, number]> = [];

vi.mock('./systemResourcesStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./systemResourcesStore')>()),
  useSystemResources: (detail: boolean, intervalMs: number) => {
    readerArgs.push([detail, intervalMs]);
    return state;
  },
}));

function setSummary(summary: ResourcesSummary | null, error = false) {
  state = { snapshot: null, summary, history: [], error };
}

const CALM: ResourcesSummary = { sampledAt: 1, cpuPercent: 23.4, memoryPercent: 61.2, disk: { mount: '/', percent: 48.1 } };

describe('HostReadout', () => {
  beforeEach(() => {
    readerArgs.length = 0;
    setSummary(CALM);
  });

  it('reads CPU, RAM and Disk in one line', () => {
    render(<HostReadout onOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: /System resources/ });
    expect(button).toHaveTextContent('CPU 23%·RAM 61%·Disk 48%');
  });

  it('asks only for the three numbers, slowly, and slower under performance mode', () => {
    const { unmount } = render(<HostReadout onOpen={vi.fn()} />);
    expect(readerArgs[0]).toEqual([false, 5000]);
    unmount();
    render(<HostReadout onOpen={vi.fn()} performanceMode />);
    expect(readerArgs[1]).toEqual([false, 10_000]);
  });

  it('opens the host details when clicked', () => {
    const onOpen = vi.fn();
    render(<HostReadout onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: /System resources/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('keeps calm figures quiet and colours them with the state in words from 85% and 95%', () => {
    setSummary({ sampledAt: 1, cpuPercent: 10, memoryPercent: 88, disk: { mount: '/', percent: 97.2 } });
    render(<HostReadout onOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: /System resources/ });
    expect(button).toHaveTextContent('CPU 10%·RAM 88% high·Disk 97% critical');
    expect(button.querySelector('.text-operator-text')).toHaveTextContent('RAM 88% high');
    expect(button.querySelector('.text-destructive')).toHaveTextContent('Disk 97% critical');
    expect(button).toHaveAttribute('aria-label', expect.stringContaining('memory 88 percent, high'));
    expect(button).toHaveAttribute('title', expect.stringContaining('Disk is /'));
  });

  it('keeps the numbers and the click target when an update fails, dimmed and said to be the last reading', () => {
    const onOpen = vi.fn();
    setSummary({ sampledAt: 1, cpuPercent: 10, memoryPercent: 88, disk: { mount: '/', percent: 48 } }, true);
    render(<HostReadout onOpen={onOpen} />);
    const button = screen.getByRole('button', { name: /last reading, update failed/ });

    expect(button).toHaveTextContent('CPU 10%·RAM 88% high·Disk 48%');
    expect(button).toHaveClass('opacity-70');
    expect(button.querySelector('.text-operator-text')).toBeNull();
    expect(button).toHaveAttribute('title', expect.stringContaining('Last reading, update failed.'));
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('says nothing of a failed update while the readings are current', () => {
    render(<HostReadout onOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: /System resources/ });

    expect(button).not.toHaveClass('opacity-70');
    expect(button.getAttribute('aria-label')).not.toMatch(/update failed/);
    expect(button.getAttribute('title')).not.toMatch(/update failed/);
  });

  it('leaves out a figure the host cannot give', () => {
    setSummary({ sampledAt: 1, cpuPercent: 5, memoryPercent: null, disk: null });
    render(<HostReadout onOpen={vi.fn()} />);
    expect(screen.getByRole('button', { name: /System resources/ })).toHaveTextContent('CPU 5%');
    expect(screen.getByRole('button', { name: /System resources/ })).not.toHaveTextContent('RAM');
  });

  it('renders nothing before the first answer or when there is nothing to show', () => {
    setSummary(null);
    const { container, rerender } = render(<HostReadout onOpen={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    setSummary({ sampledAt: 1, cpuPercent: null, memoryPercent: null, disk: null });
    rerender(<HostReadout onOpen={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
