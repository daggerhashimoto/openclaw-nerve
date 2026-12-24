import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Menu, MenuCheck, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuTrigger } from './Menu';
import { Popover, PopoverContent, PopoverTrigger } from './Popover';
import { SentenceSetting } from './SentenceSetting';

beforeAll(() => {
  // jsdom has neither, and Radix asks for both
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('Menu', () => {
  function Example({ onOpen, onDelete = vi.fn() }: { onOpen: () => void; onDelete?: () => void }) {
    const [effort, setEffort] = useState('medium');
    const [hidden, setHidden] = useState(false);
    return (
      <Menu>
        <MenuTrigger><button type="button">{effort}</button></MenuTrigger>
        <MenuContent>
          <MenuChoices label="Effort" value={effort} onValueChange={setEffort}>
            <MenuChoice value="medium">Medium</MenuChoice>
            <MenuChoice value="high" side="slow">High</MenuChoice>
          </MenuChoices>
          <MenuCheck checked={hidden} onCheckedChange={(next) => setHidden(next === true)}>Hide crons</MenuCheck>
          <MenuItem onSelect={onOpen}>Open in Chat</MenuItem>
          <MenuItem tone="failed" onSelect={onDelete}>Delete</MenuItem>
        </MenuContent>
      </Menu>
    );
  }

  it('opens, moves and picks with the keyboard, and gives the focus back', async () => {
    const onOpen = vi.fn();
    render(<Example onOpen={onOpen} />);
    const trigger = screen.getByRole('button', { name: 'medium' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('menuitemradio', { name: 'Medium' })).toBeChecked();
    await userEvent.keyboard('{End}{ArrowUp}{Enter}');
    expect(onOpen).toHaveBeenCalledOnce();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('uses up Escape, and marks itself as its owner', async () => {
    const outer = vi.fn();
    const listen = (event: KeyboardEvent) => outer(event.defaultPrevented);
    window.addEventListener('keydown', listen);
    render(<Example onOpen={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'medium' }));
    expect(await screen.findByRole('menu')).toHaveAttribute('data-owns-escape');
    outer.mockClear();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(outer).toHaveBeenLastCalledWith(true);
    window.removeEventListener('keydown', listen);
  });

  it('stays open while something in it is switched', async () => {
    render(<Example onOpen={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'medium' }));
    await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Hide crons' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Hide crons' })).toBeChecked();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });
});

describe('Popover', () => {
  it('closes on Escape and gives the focus back', async () => {
    render(
      <Popover>
        <PopoverTrigger><button type="button">More</button></PopoverTrigger>
        <PopoverContent aria-label="More"><button type="button">Inside</button></PopoverContent>
      </Popover>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(await screen.findByRole('dialog', { name: 'More' })).toHaveAttribute('data-owns-escape');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'More' })).toHaveFocus());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('SentenceSetting', () => {
  const AGENTS = [{ value: 'atlas', label: 'Atlas' }, { value: 'forge', label: 'Forge' }];

  it('says what it sets and to what, and picks from its menu', async () => {
    const onChange = vi.fn();
    render(<SentenceSetting label="Agent" value="atlas" options={AGENTS} onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Agent: Atlas' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Forge' }));
    expect(onChange).toHaveBeenCalledWith('forge');
  });

  it('is typed over, and selects itself for that', async () => {
    const onChange = vi.fn();
    render(<SentenceSetting label="Time" typed value="14:00" onChange={onChange} />);
    await userEvent.tab();
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Time' });
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 5]);
    await userEvent.keyboard('9');
    expect(onChange).toHaveBeenCalledWith('9');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('steps with Up and Down, and opens its menu with Alt and Down', async () => {
    const onStep = vi.fn();
    render(<SentenceSetting label="Time" typed value="14:00" onChange={vi.fn()} onStep={onStep} options={[{ value: '08:00', label: '08:00' }]} />);
    await userEvent.tab();
    await userEvent.keyboard('{ArrowUp}{ArrowDown}');
    expect(onStep.mock.calls).toEqual([[1], [-1]]);
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(await screen.findByRole('menuitemradio', { name: '08:00' })).toBeInTheDocument();
  });
});
