import { Component } from 'react';

/** Where the focus can stand in a part that the other layout draws elsewhere, and what takes it over there. */
const OPEN_TAB = '.side-panel [role="tab"][aria-selected="true"]';
const PLACES = [
  { inside: '[data-files]', next: ['[data-files]:not([data-away]) [data-files-tool]', '#main-chat [data-files-tool]'] },
  { inside: '.side-panel[data-tab="agents"]', next: [OPEN_TAB, '[data-opens="agents"]'] },
  { inside: '.side-panel, [data-opens]', next: [OPEN_TAB, '[data-opens="panel"]'] },
];

/**
 * Keeps the keyboard's place when the window goes from the wide to the compact layout or back. Files and
 * the side panel are drawn anew then, and what had the focus in them is gone. A class, because only
 * `getSnapshotBeforeUpdate` can look at the page just before React changes it.
 */
export class LayoutFocus extends Component<{ compact: boolean }> {
  getSnapshotBeforeUpdate(before: { compact: boolean }) {
    if (before.compact === this.props.compact) return null;
    return PLACES.find(({ inside }) => document.activeElement?.closest(inside)) ?? null;
  }

  componentDidUpdate(_before: unknown, _state: unknown, place: (typeof PLACES)[number] | null) {
    if (!place || (document.activeElement && document.activeElement !== document.body)) return;
    for (const selector of place.next) {
      const home = document.querySelector<HTMLElement>(selector);
      if (home) return home.focus({ preventScroll: true });
    }
  }

  render() {
    return null;
  }
}
