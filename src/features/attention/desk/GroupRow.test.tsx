import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { Fold } from '../folds';
import { createComposer, createExpandedStore, TriageProvider, type Triage } from '../triage';
import type { AttentionItem } from '../types';
import { GroupRow } from './GroupRow';
import { InDesk } from './InDesk';
import type { Sight } from './ItemRow';

const command = (id: string): AttentionItem => ({
  key: `approvals:${id}:approval`, source: 'approvals', sourceId: id, kind: 'approval', section: 'decide', ownerId: 'ada', title: `make ${id}`,
  updatedAt: 1000, priority: 'high', freshness: 'live', open: null, detail: { command: `make ${id}`, decisions: ['allow-once', 'deny'] },
});
const fold: Fold = { key: 'fold:ada:approval', kind: 'approval', agentId: 'ada', items: ['a', 'b', 'c'].map(command) };

function show(sight: Sight, open = true) {
  const press = { all: vi.fn(), reveal: vi.fn(), toggle: vi.fn() };
  function Group() {
    const [triage] = useState<Triage>(() => {
      const expanded = createExpandedStore();
      if (open) expanded.toggle(fold.key);
      return { composer: createComposer(), expanded, register: () => () => {}, hintKey: null, hints: false, undo: () => {} };
    });
    return (
      <InDesk>
        <TriageProvider value={triage}>
          <GroupRow open={fold.items.length} fold={fold} sight={sight} onToggle={press.toggle} onReveal={press.reveal} onAll={press.all}>rows</GroupRow>
        </TriageProvider>
      </InDesk>
    );
  }
  render(<Group />);
  return press;
}

it('allows all of its commands only once every one of them was on screen', () => {
  const press = show('whole');
  const all = screen.getByRole('button', { name: 'Allow 3' });
  expect(all).toHaveAttribute('aria-disabled', 'true');
  expect(all).toHaveAttribute('title', 'Scroll through all of the commands first');
  all.click();
  expect(press.all).not.toHaveBeenCalled();
});

it('allows them when all were read', () => {
  const press = show('read');
  screen.getByRole('button', { name: 'Allow 3' }).click();
  expect(press.all).toHaveBeenCalledOnce();
});

it('brings what a row cuts off into view first, and opens before anything', () => {
  const cut = show('cut');
  screen.getByRole('button', { name: 'Show in full' }).click();
  expect(cut.reveal).toHaveBeenCalledOnce();
  expect(cut.all).not.toHaveBeenCalled();
});

it('has nothing to allow while it is closed', () => {
  show('read', false);
  expect(screen.queryByRole('button', { name: 'Allow 3' })).toBeNull();
});
