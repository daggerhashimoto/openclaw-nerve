import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkspaceTabs, type TabId } from './WorkspaceTabs';

function Rail({ board }: { board: boolean }) {
  const [active, setActive] = useState<TabId>('memory');
  return <WorkspaceTabs activeTab={active} onTabChange={setActive} showKanban={board} cronCount={12} />;
}

describe('Workspace tab navigation', () => {
  it.each([true, false])('keeps the selected tab and keyboard focus together (board: %s)', async board => {
    const user = userEvent.setup();
    render(<Rail board={board} />);
    await user.tab();
    for (const [key, id] of [
      ['ArrowLeft', 'config'], ['ArrowRight', 'memory'], ['ArrowDown', 'crons'],
      ['ArrowRight', board ? 'kanban' : 'config'], ['Home', 'memory'], ['End', 'config'],
    ]) {
      await user.keyboard('{' + key + '}');
      const selected = screen.getByRole('tab', { selected: true });
      expect(selected).toHaveFocus();
      expect(selected).toHaveAttribute('aria-controls', 'workspace-tabpanel-' + id);
      expect(screen.getAllByRole('tab').filter(tab => tab.tabIndex === 0)).toEqual([selected]);
    }
  });
});
