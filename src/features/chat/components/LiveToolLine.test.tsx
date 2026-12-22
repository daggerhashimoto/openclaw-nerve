import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { LiveToolLine } from './LiveToolLine';
import { RunClock } from './RunClock';

const NOW = new Date('2026-12-22T04:00:00Z').getTime();

function call(id: string, over: Partial<ActivityLogEntry> = {}): ActivityLogEntry {
  return {
    id, toolName: 'read', description: `reading src/${id}.ts`, explanation: `Reading ${id}.ts`,
    startedAt: NOW, phase: 'running', ...over,
  };
}
const ended = (id: string, tookMs = 4000) => call(id, { phase: 'completed', completedAt: NOW + tookMs });

const line = () => screen.getByRole('group', { name: 'Current tool call' });
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('LiveToolLine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('is one line for many calls: the newest, with the others counted', () => {
    render(<LiveToolLine entries={[ended('z'), call('a'), call('b'), call('c')]} />);
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(line()).toHaveTextContent('Reading c.ts+2 more');
    expect(line()).not.toHaveTextContent('Reading a.ts');
    expect(line()).toHaveAttribute('data-state', 'live');
    expect(screen.getByText('Reading c.ts')).toHaveClass('live-tool-shimmer');
    expect(screen.getByText('Reading c.ts')).toHaveAttribute('title', 'reading src/c.ts');
  });

  it('holds each text long enough to read and skips to the latest of a burst', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a')]} />);
    pass(100);
    rerender(<LiveToolLine entries={[ended('a'), call('b')]} />);
    pass(200);
    expect(line()).toHaveTextContent('Reading a.ts');
    rerender(<LiveToolLine entries={[ended('a'), ended('b'), call('c')]} />);
    pass(399);
    expect(line()).toHaveTextContent('Reading a.ts');
    pass(1);
    expect(line()).toHaveTextContent('Reading c.ts');
  });

  it('changes at once when the text has been up long enough', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a')]} />);
    pass(5000);
    rerender(<LiveToolLine entries={[ended('a'), call('b')]} />);
    pass(0);
    expect(line()).toHaveTextContent('Reading b.ts');
  });

  it('stays lit through the gap between two calls', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a')]} />);
    pass(3000);
    rerender(<LiveToolLine entries={[ended('a')]} />);
    pass(500);
    expect(line()).toHaveAttribute('data-state', 'live');
    rerender(<LiveToolLine entries={[ended('a'), call('b')]} />);
    pass(0);
    expect(line()).toHaveTextContent('Reading b.ts');
    expect(line()).toHaveAttribute('data-state', 'live');
  });

  it('goes dark with the time it took once nothing follows', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a')]} />);
    pass(4000);
    rerender(<LiveToolLine entries={[ended('a', 4000)]} />);
    pass(900);
    expect(line()).toHaveAttribute('data-state', 'off');
    expect(line()).toHaveTextContent('Reading a.ts4.0s');
    expect(screen.getByText('Reading a.ts')).not.toHaveClass('live-tool-shimmer');
  });

  it('counts down as calls at the same time end, and never back up', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a'), call('b'), call('c')]} />);
    pass(1000);
    expect(line()).toHaveTextContent('+2 more');
    rerender(<LiveToolLine entries={[ended('a'), call('b'), call('c')]} />);
    pass(0);
    expect(line()).toHaveTextContent('+1 more');
    rerender(<LiveToolLine entries={[ended('a'), ended('b'), call('c')]} />);
    pass(0);
    expect(line()).not.toHaveTextContent('more');
    rerender(<LiveToolLine entries={[ended('a'), ended('b'), ended('c')]} />);
    expect(line()).toHaveTextContent('Reading c.ts');
    expect(line()).toHaveAttribute('data-state', 'live');
    expect(line()).not.toHaveTextContent('more');
  });

  it('drops the count at once when calls end together', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a'), call('b')]} />);
    pass(1000);
    rerender(<LiveToolLine entries={[ended('a'), ended('b')]} />);
    expect(line()).toHaveAttribute('data-state', 'live');
    expect(line()).not.toHaveTextContent('more');
  });

  it('counts what is out now while the text of an ended call is still up', () => {
    const { rerender } = render(<LiveToolLine entries={[call('a'), call('b'), call('c')]} />);
    pass(100);
    rerender(<LiveToolLine entries={[call('a'), ended('b'), ended('c')]} />);
    expect(line()).toHaveTextContent('Reading c.ts+1 more');
    pass(600);
    expect(line()).toHaveTextContent('Reading a.ts');
    expect(line()).not.toHaveTextContent('more');
  });

  it('ends on the call that ended last, not the one that started last', () => {
    const { rerender } = render(<LiveToolLine entries={[call('slow'), ended('quick', 1000)]} />);
    pass(4000);
    rerender(<LiveToolLine entries={[ended('slow', 4000), ended('quick', 1000)]} />);
    pass(900);
    expect(line()).toHaveAttribute('data-state', 'off');
    expect(line()).toHaveTextContent('Reading slow.ts4.0s');
  });

  it('tells screen readers each new text, from one place, and leaves the clock out', () => {
    const { rerender } = render(<RunClock start={NOW} visible><LiveToolLine entries={[call('a')]} /></RunClock>);
    pass(3000);
    const spoken = screen.getByText('Reading a.ts').parentElement!;
    expect(spoken).toHaveAttribute('aria-live', 'polite');
    expect(spoken).toHaveTextContent(/^Reading a\.ts$/);
    expect(line()).toHaveAttribute('aria-live', 'off');
    rerender(<RunClock start={NOW} visible><LiveToolLine entries={[ended('a'), call('b')]} /></RunClock>);
    pass(0);
    expect(screen.getByText('Reading b.ts').parentElement).toBe(spoken);
  });

  it('names a call that is still out after a newer one ended', () => {
    render(<LiveToolLine entries={[call('slow'), ended('quick')]} />);
    expect(line()).toHaveTextContent('Reading slow.ts');
    expect(line()).not.toHaveTextContent('more');
  });

  it('shortens a long script in the tooltip', () => {
    render(<LiveToolLine entries={[call('a', { description: 'x'.repeat(5000) })]} />);
    expect(screen.getByText('Reading a.ts').title).toHaveLength(301);
  });

  it('starts its clock at two seconds', () => {
    render(<RunClock start={NOW} visible><LiveToolLine entries={[call('a')]} /></RunClock>);
    pass(1000);
    expect(line()).not.toHaveTextContent(/\d\d:\d\d/);
    pass(1000);
    expect(line()).toHaveTextContent('Reading a.ts00:02');
  });

  it('shows nothing before the first call', () => {
    const { container } = render(<LiveToolLine entries={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
