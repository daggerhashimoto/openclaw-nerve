import type { ReactNode } from 'react';

export interface Command {
  id: string;
  label: string;
  shortcut?: string;
  icon?: ReactNode;
  action: () => void;
  category?: 'navigation' | 'actions' | 'settings' | 'appearance' | 'voice' | 'kanban' | 'sessions' | 'agents' | 'messages' | 'paths' | 'memories' | 'tasks';
  detail?: string;
  exact?: boolean;
  keywords?: string[];
  isActive?: boolean;
}
