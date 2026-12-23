import '@testing-library/jest-dom';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TabStrip } from './TabStrip';

const TABS = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two', disabled: true }, { id: 'three', name: 'Three' }] as const;
type Id = (typeof TABS)[number]['id'];

function Strip() {
  const [active, setActive] = useState<Id>('one');
  return <TabStrip label="Pages" tabs={TABS} active={active} onChange={setActive} idOf={(id) => `tab-${id}`} panelOf={(id) => `page-${id}`} />;
}

describe('TabStrip', () => {
  it('is one stop of Tab, on the open tab, which names its page', () => {
    render(<Strip />);
    const one = screen.getByRole('tab', { name: 'One', selected: true });
    expect(one).toHaveAttribute('aria-controls', 'page-one');
    expect(screen.getAllByRole('tab').filter((tab) => tab.tabIndex === 0)).toEqual([one]);
  });

  it('opens a tab on a press', () => {
    render(<Strip />);
    fireEvent.click(screen.getByRole('tab', { name: 'Three' }));
    expect(screen.getByRole('tab', { name: 'Three' })).toHaveAttribute('aria-selected', 'true');
  });

  it('moves with the arrows, Home and End, past a tab that is off, and leaves shortcuts alone', () => {
    render(<Strip />);
    const list = screen.getByRole('tablist', { name: 'Pages' });
    const press = (key: string, more = {}) => fireEvent.keyDown(list, { key, ...more });
    press('ArrowRight');
    expect(screen.getByRole('tab', { name: 'Three', selected: true })).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByRole('tab', { name: 'One', selected: true })).toHaveFocus();
    press('End');
    expect(screen.getByRole('tab', { name: 'Three', selected: true })).toHaveFocus();
    press('Home', { metaKey: true });
    expect(screen.getByRole('tab', { name: 'Three', selected: true })).toHaveFocus();
  });
});
