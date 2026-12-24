import { useState } from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PanelTab } from './sidePanelState';
import { WorkspaceTabs, type TabLamps } from './WorkspaceTabs';

function Rail({ board, lamps = {} }: { board: boolean; lamps?: TabLamps }) {
  const [active, setActive] = useState<PanelTab>('agents');
  return <><WorkspaceTabs activeTab={active} onTabChange={setActive} showTasks={board} lamps={lamps} /><button type="button">After</button></>;
}

describe('Side panel tabs', () => {
  it.each([true, false])('keeps the open tab and the focus together (board: %s)', async board => {
    const user = userEvent.setup();
    render(<Rail board={board} />);
    await user.tab();
    for (const [key, id] of [
      ['ArrowLeft', 'config'], ['ArrowRight', 'agents'], ['ArrowRight', 'memory'], ['ArrowRight', 'crons'],
      ['ArrowRight', board ? 'tasks' : 'config'], ['Home', 'agents'], ['End', 'config'],
    ]) {
      await user.keyboard('{' + key + '}');
      const selected = screen.getByRole('tab', { selected: true });
      expect(selected).toHaveFocus();
      expect(selected).toHaveAttribute('aria-controls', 'workspace-tabpanel-' + id);
      expect(screen.getAllByRole('tab').filter(tab => tab.tabIndex === 0)).toEqual([selected]);
    }
    // One press of Tab leaves them all
    await user.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  });

  it('puts a named lamp on a tab, and no number', () => {
    render(<Rail board lamps={{ crons: { state: 'error', label: '3 failed' }, tasks: null }} />);
    expect(screen.getByRole('tab', { name: 'Crons 3 failed' })).toHaveTextContent(/^Crons$/);
    expect(screen.getByRole('img', { name: '3 failed' })).toHaveAttribute('data-state', 'error');
    expect(screen.getByRole('tab', { name: 'Tasks' })).toBeInTheDocument();
  });
});
