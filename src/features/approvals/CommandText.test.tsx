import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ExecApproval } from '@/features/attention/execApprovals';
import { CommandOk } from './ApprovalControls';

/** The places that were asked about, each with what it calls once it was on screen. */
const asked: { mark: Element; block?: Element; seen: () => void }[] = [];
vi.mock('@/lib/onScreen', () => ({
  onceOnScreen: (mark: Element, seen: () => void, block?: Element) => {
    asked.push({ mark, block, seen });
    return () => {};
  },
}));

const command: ExecApproval = {
  id: 'a', command: 'npm run build\nrm -rf ./everything', decisions: ['allow-once', 'allow-always', 'deny'], createdAt: 1,
};
const allow = () => screen.getByRole('button', { name: 'Allow once' });

beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

it('stays locked until the beginning and the end of the command were on screen', () => {
  const onDecide = vi.fn();
  render(<CommandOk approval={command} onDecide={onDecide} />);
  const text = screen.getByLabelText('Command');
  expect(asked.map(({ block }) => block)).toEqual([text, text]);
  expect(asked.map(({ mark }) => [...text.childNodes].indexOf(mark as ChildNode))).toEqual([0, 2]);
  expect(text).toHaveTextContent('npm run build rm -rf ./everything');

  allow().click();
  screen.getByRole('button', { name: 'More ways to allow it' }).click();
  expect(screen.queryByRole('menuitem')).toBeNull();
  expect(onDecide).not.toHaveBeenCalled();

  act(() => asked[0].seen());
  expect(allow()).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByText('Scroll to the end of the command first.')).toBeInTheDocument();
  act(() => asked[1].seen());
  expect(allow()).not.toHaveAttribute('aria-disabled');
  allow().click();
  expect(onDecide).toHaveBeenCalledExactlyOnceWith('allow-once');
});

it('can be denied unread', () => {
  const onDecide = vi.fn();
  render(<CommandOk approval={command} onDecide={onDecide} />);
  screen.getByRole('button', { name: 'Deny' }).click();
  expect(onDecide).toHaveBeenCalledExactlyOnceWith('deny');
});
