import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { numberKeyOf } from '@/lib/numberKeys';
import { Choice } from './Choice';
import { Option, OptionList } from './Options';

function Database({ onPick }: { onPick?: (value: number) => void }) {
  const [picked, setPicked] = useState(0);
  return (
    <OptionList label="Which database?">
      {['Postgres', 'pgvector', 'Hosted'].map((label, index) => (
        <Option
          key={label}
          number={index + 1}
          label={label}
          recommended={index === 0}
          description="Nothing new."
          picked={picked === index + 1}
          onClick={() => { setPicked(index + 1); onPick?.(index + 1); }}
        />
      ))}
    </OptionList>
  );
}

describe('OptionList', () => {
  it('is a radio group whose rows say their label and description', () => {
    render(<Database />);
    expect(screen.getByRole('radiogroup', { name: 'Which database?' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Postgres Recommended. Nothing new.' })).toHaveAttribute('aria-keyshortcuts', '1');
  });

  it('moves with the arrows, Home and End, and picks with Enter or Space', async () => {
    const onPick = vi.fn();
    render(<Database onPick={onPick} />);
    const rows = screen.getAllByRole('radio');
    await userEvent.tab();
    expect(rows[0]).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(rows[2]).toHaveFocus();
    await userEvent.keyboard('{Home}{ArrowDown}');
    expect(rows[1]).toHaveFocus();
    expect(onPick).not.toHaveBeenCalled();
    await userEvent.keyboard(' ');
    await userEvent.keyboard('{End}{Enter}');
    expect(onPick.mock.calls).toEqual([[2], [3]]);
    expect(rows[2]).toBeChecked();
  });

  it('has checkboxes when several answers are allowed', () => {
    render(<OptionList multiple label="Which files?"><Option label="Docs" picked /></OptionList>);
    expect(screen.getByRole('group', { name: 'Which files?' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Docs' })).toBeChecked();
  });
});

describe('numberKeyOf', () => {
  const press = (key: string, target: EventTarget | null = document.body, held: Partial<KeyboardEvent> = {}) =>
    numberKeyOf({ key, target, metaKey: false, ctrlKey: false, altKey: false, ...held });

  it('reads 1 to 9', () => {
    expect([press('1'), press('9'), press('0'), press('a'), press('F1')]).toEqual([1, 9, null, null, null]);
  });

  it('leaves the key to somebody who is typing, and to shortcuts', () => {
    expect(press('1', document.createElement('textarea'))).toBeNull();
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    expect(press('1', editable)).toBeNull();
    expect(press('1', document.body, { metaKey: true })).toBeNull();
  });
});

describe('Choice', () => {
  function When({ onChange }: { onChange?: (value: string) => void }) {
    const [value, setValue] = useState<'days' | 'interval' | 'once'>('days');
    return (
      <Choice
        label="When"
        value={value}
        onChange={(next) => { setValue(next); onChange?.(next); }}
        options={[{ value: 'days', label: 'Days' }, { value: 'interval', label: 'Interval', disabled: true }, { value: 'once', label: 'Once' }]}
      />
    );
  }

  it('is reached with one Tab press and picks as the arrows move', async () => {
    const onChange = vi.fn();
    render(<><When onChange={onChange} /><button type="button">After</button></>);
    await userEvent.tab();
    expect(screen.getByRole('radio', { name: 'Days' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'Once' })).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'Once' })).toBeChecked();
    await userEvent.keyboard('{Home}');
    expect(onChange.mock.calls).toEqual([['once'], ['days']]);
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  });
});
