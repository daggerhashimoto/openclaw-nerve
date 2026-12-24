import type { PanelTab } from './sidePanelState';

export const tabId = (tab: PanelTab) => `workspace-tab-${tab}`;
export const tabPanelId = (tab: PanelTab) => `workspace-tabpanel-${tab}`;
