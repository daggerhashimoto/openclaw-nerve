/**
 * WorkspaceTabs: the workspace's shared section switcher.
 * Roving focus follows selection. Layout responds to the column, not the window.
 */

import { useCallback } from 'react';
import { BookOpen, Clock3, Columns3, SlidersHorizontal, type LucideIcon } from 'lucide-react';

export type TabId = 'memory' | 'crons' | 'config' | 'kanban';

interface Tab {
  id: TabId;
  label: string;
  icon: LucideIcon;
}

const TABS: Tab[] = [
  { id: 'memory', label: 'Memory', icon: BookOpen },
  { id: 'crons', label: 'Crons', icon: Clock3 },
  { id: 'kanban', label: 'Tasks', icon: Columns3 },
  { id: 'config', label: 'Config', icon: SlidersHorizontal },
];

interface WorkspaceTabsProps {
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  cronCount?: number;
  kanbanCount?: number;
  showKanban?: boolean;
}

/** Horizontal tab bar for workspace sections (Memory, Crons, Tasks, Config). */
export function WorkspaceTabs({ activeTab, onTabChange, cronCount, kanbanCount, showKanban = true }: WorkspaceTabsProps) {
  const tabs = showKanban ? TABS : TABS.filter(tab => tab.id !== 'kanban');
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const current = Math.max(0, tabs.findIndex(t => t.id === activeTab));
    let index: number;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown': index = (current + 1) % tabs.length; break;
      case 'ArrowLeft':
      case 'ArrowUp': index = (current + tabs.length - 1) % tabs.length; break;
      case 'Home': index = 0; break;
      case 'End': index = tabs.length - 1; break;
      default: return;
    }
    e.preventDefault();
    onTabChange(tabs[index].id);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus();
  }, [activeTab, onTabChange, tabs]);

  return (
    <div
      className="ws-tabs"
      role="tablist"
      aria-label="Workspace tabs"
      onKeyDown={handleKeyDown}
    >
      {tabs.map((tab) => {
        const isActive = tab.id === activeTab;
        const badge = tab.id === 'crons' && cronCount ? cronCount
          : tab.id === 'kanban' && kanbanCount ? kanbanCount
          : undefined;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            title={tab.label}
            aria-selected={isActive}
            aria-controls={`workspace-tabpanel-${tab.id}`}
            id={`workspace-tab-${tab.id}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onTabChange(tab.id)}
          >
            <tab.icon size={15} aria-hidden="true" />
            <span>{tab.label}</span>
            {badge !== undefined && (
              <span className="ws-tab-count">{badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
