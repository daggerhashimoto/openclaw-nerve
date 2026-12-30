import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkStep } from './steps';
import { ToolInUse } from './ToolInUse';

const NOW = 1_795_865_000_000;
const call = (id: string, command: string, more: Partial<NonNullable<WorkStep['live']>> = {}): WorkStep => ({
  key: `live-${id}`, kind: 'call', at: NOW, callId: id, call: { name: 'exec', input: { command } }, rawText: '', preview: `exec: ${command}`, failed: false,
  live: { id, toolName: 'exec', description: command, explanation: 'Running a command', startedAt: NOW, phase: 'running', ...more },
});
const shown = () => screen.getByTitle(/^exec: /).textContent;

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

it('is one line for many calls: the newest, with the others counted', () => {
  render(<ToolInUse calls={[call('a', 'make a'), call('b', 'make b'), call('c', 'make c')]} />);
  expect(shown()).toBe('Running make c');
  expect(screen.getByText('and 2 more')).toBeInTheDocument();
});

it('counts a script and the call it makes as one', () => {
  render(<ToolInUse calls={[call('script', 'node run.js'), call('inner', 'make', { parentId: 'script' })]} />);
  expect(shown()).toBe('Building the project');
  expect(screen.queryByText(/more$/)).toBeNull();
});

it('holds each text long enough to read, and skips to the latest of a burst', () => {
  const { rerender } = render(<ToolInUse calls={[call('a', 'make a')]} />);
  rerender(<ToolInUse calls={[call('b', 'make b')]} />);
  rerender(<ToolInUse calls={[call('c', 'make c')]} />);
  expect(shown()).toBe('Running make a');
  act(() => { vi.advanceTimersByTime(5000); });
  expect(shown()).toBe('Running make c');
});

it('prefers an author title on an exec call over the raw shell command', () => {
  const titled: WorkStep = {
    ...call('a', 'cd /home/ubuntu && timeout 30 openclaw codex --help'),
    call: { name: 'Bash', input: { command: 'cd /home/ubuntu && timeout 30 openclaw codex --help', description: 'Check Codex CLI and login state' } },
  };
  render(<ToolInUse calls={[titled]} />);
  expect(shown()).toBe('Check Codex CLI and login state');
});

it('shows nothing before the first call', () => {
  const { container } = render(<ToolInUse calls={[]} />);
  expect(container).toBeEmptyDOMElement();
});
