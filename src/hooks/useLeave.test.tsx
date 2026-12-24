import { useRef } from 'react';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useLeave } from './useLeave';

function Part({ onLeave }: { onLeave: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useLeave(root, onLeave);
  return <div ref={root}><button type="button">Submit</button></div>;
}

async function setUp(before: () => void) {
  const onLeave = vi.fn();
  const page = (shown: boolean) => <>{shown && <Part onLeave={onLeave} />}<button type="button">Elsewhere</button></>;
  const { rerender } = render(page(true));
  act(before);
  await act(async () => rerender(page(false)));
  return onLeave;
}
const button = (name: string) => screen.getByRole('button', { name });

describe('a part that goes away', () => {
  it('tells when the focus was in it', async () => {
    expect(await setUp(() => button('Submit').focus())).toHaveBeenCalledTimes(1);
  });

  it('tells when the button lost the focus to nobody', async () => {
    expect(await setUp(() => { button('Submit').focus(); button('Submit').blur(); })).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the focus is elsewhere, or never was in it', async () => {
    expect(await setUp(() => { button('Submit').focus(); button('Elsewhere').focus(); })).not.toHaveBeenCalled();
  });

  it('says nothing when nobody was in it', async () => {
    expect(await setUp(() => {})).not.toHaveBeenCalled();
  });
});
