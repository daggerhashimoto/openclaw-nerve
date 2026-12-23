import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeader } from './ChatHeader';

const lacks = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/gatewayMethods', () => ({ useGatewayLacks: (...methods: string[]) => methods.every((method) => lacks.has(method)) }));

describe('ChatHeader', () => {
  beforeEach(() => lacks.clear());

  it('says the chat’s name and what kind of chat it is', () => {
    render(<ChatHeader title="Fix the parser" kind="Ada, subagent" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Fix the parser' })).toHaveAttribute('title', 'Fix the parser');
    expect(screen.getByText('Ada, subagent')).toBeInTheDocument();
  });

  it('offers search, a call and a reset by name', () => {
    const [onSearch, onCall, onReset] = [vi.fn(), vi.fn(), vi.fn()];
    render(<ChatHeader title="Ada" agentName="Ada" onSearch={onSearch} onCall={onCall} onReset={onReset} />);
    fireEvent.click(screen.getByRole('button', { name: 'Search this chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Call Ada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset the chat' }));
    for (const act of [onSearch, onCall, onReset]) expect(act).toHaveBeenCalledTimes(1);
  });

  it('leaves out what the gateway is known not to offer', () => {
    lacks.add('sessions.reset').add('talk.catalog').add('talk.client.create');
    render(<ChatHeader title="Ada" onCall={vi.fn()} onReset={vi.fn()} />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('stands the background processes before search', () => {
    render(<ChatHeader title="Ada" onSearch={vi.fn()} processes={<button type="button">2</button>} />);
    expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual(['2', 'Search this chat']);
  });

  it('brings the files back, and puts the top bar of a phone away', () => {
    const [files, bar] = [vi.fn(), vi.fn()];
    const { rerender } = render(<ChatHeader title="Ada" onToggleFileBrowser={files} onToggleMobileTopBar={bar} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide the top bar' }));
    expect(files).toHaveBeenCalledTimes(1);
    expect(bar).toHaveBeenCalledTimes(1);
    rerender(<ChatHeader title="Ada" onToggleFileBrowser={files} isFileBrowserCollapsed={false} onToggleMobileTopBar={bar} isMobileTopBarHidden />);
    expect(screen.getByRole('button', { name: 'Hide files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show the top bar' })).toBeInTheDocument();
  });
});
