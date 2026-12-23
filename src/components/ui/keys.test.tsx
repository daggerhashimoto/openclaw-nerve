import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Search } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { AgentKey, AgentKeyButton, KeyWordButton } from './AgentKey';
import { ChipButton, Chip } from './Chip';
import { ToolButton } from './ToolButton';
import { WordButton } from './WordButton';

describe('AgentKey', () => {
  it('shows the first letter, and says the name and what the agent does', () => {
    render(<AgentKey name="scout" state="operator" />);
    const key = screen.getByRole('img', { name: 'scout, waits for you' });
    expect(key).toHaveTextContent('S');
    expect(key).toHaveAttribute('data-state', 'operator');
  });

  it.each([['off', 'Forge'], ['live', 'Forge, works'], ['error', 'Forge, failed']] as const)('names the state %s', (state, name) => {
    render(<AgentKey name="Forge" state={state} />);
    expect(screen.getByRole('img', { name })).toBeInTheDocument();
  });

  it('shows two letters when it gets them', () => {
    render(<AgentKey name="Atlas" letters="At" size={22} />);
    const key = screen.getByRole('img', { name: 'Atlas' });
    expect(key).toHaveTextContent('At');
    expect(key).toHaveAttribute('data-letters', '2');
    expect(key).toHaveAttribute('data-size', '22');
  });

  it('is silent beside the name it belongs to', () => {
    render(<AgentKey name="Atlas" decorative />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByTitle('Atlas')).toBeNull();
  });

  it('filters as a pressed button, and has no pressed state when it only acts', async () => {
    const onClick = vi.fn();
    render(
      <>
        <KeyWordButton picked>All</KeyWordButton>
        <AgentKeyButton name="Atlas" picked={false} onClick={onClick} />
        <AgentKeyButton name="Forge" state="live" />
      </>,
    );
    expect(screen.getByRole('button', { name: 'All', pressed: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Atlas', pressed: false }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Forge, works' })).not.toHaveAttribute('aria-pressed');
  });
});

describe('ToolButton', () => {
  it('names a bare icon and shows the name as a tooltip', () => {
    render(<ToolButton icon={Search} label="Search" />);
    expect(screen.getByRole('button', { name: 'Search' })).toHaveAttribute('title', 'Search');
  });

  it('shows its label as the word, or a shorter one beside the full name', () => {
    render(<><ToolButton label="Cancel" word /><ToolButton label="Open the board" word="Board" pressed /></>);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveTextContent('Cancel');
    const board = screen.getByRole('button', { name: 'Open the board', pressed: true });
    expect(board).toHaveTextContent('Board');
  });
});

describe('WordButton and Chip', () => {
  it('can be a link', () => {
    render(<WordButton asChild tone="info"><a href="/chat">Open this run</a></WordButton>);
    expect(screen.getByRole('link', { name: 'Open this run' })).toHaveAttribute('data-tone', 'info');
  });

  it('is pressed only when it is a choice', () => {
    render(<><ChipButton picked>High</ChipButton><ChipButton dashed>label</ChipButton></>);
    expect(screen.getByRole('button', { name: 'High', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'label' })).not.toHaveAttribute('aria-pressed');
  });

  it('names the cross that takes a chip away', async () => {
    const onRemove = vi.fn();
    render(<Chip onRemove={onRemove} removeLabel="Remove launch">launch</Chip>);
    await userEvent.click(screen.getByRole('button', { name: 'Remove launch' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
