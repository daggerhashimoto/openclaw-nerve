import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelBack, PanelBar, PanelScroll, PanelSearch } from './PanelParts';
import { PanelContext, ShownContext, usePanelPage, type PanelValue } from './panelContext';
import { PanelPages } from './PanelPages';
import { resetPages } from './panelPages';

const PANEL: PanelValue = {
  tab: 'crons', active: true, wide: false, compact: false, request: null, tell: vi.fn(), lost: { since: null, trying: false, tryNow: vi.fn() },
};

function Crons() {
  const page = usePanelPage('brief');
  const [search, setSearch] = useState('');
  return (
    <PanelPages
      page={page}
      list={(
        <>
          <PanelBar><PanelSearch label="Search crons" value={search} onChange={setSearch} /></PanelBar>
          <PanelScroll data-testid="list">
            {['triage', 'brief'].map((id) => (
              <div key={id} data-row={id} data-shown={page.shown === id}>
                <button type="button" onClick={(event) => page.open(id, event)}>{id}</button>
              </div>
            ))}
          </PanelScroll>
        </>
      )}
    >
      {(id) => (
        <>
          <PanelBar><PanelBack onClick={page.close}>All crons</PanelBack></PanelBar>
          <PanelScroll data-testid="page">
            page of {id}
            <button type="button" onClick={() => page.open(`edit:${id}`)}>Edit</button>
          </PanelScroll>
        </>
      )}
    </PanelPages>
  );
}

const panel = (rest: Partial<PanelValue> = {}) => (
  <PanelContext.Provider value={{ ...PANEL, ...rest }}>
    <ShownContext.Provider value={rest.active ?? true}><Crons /></ShownContext.Provider>
  </PanelContext.Provider>
);
const list = () => screen.getByTestId('list');

/** jsdom has no layout, so the list says itself that it can be seen. */
function scrollTo(element: HTMLElement, top: number) {
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: 500 });
  element.scrollTop = top;
  fireEvent.scroll(element);
}

describe('PanelPages', () => {
  it('keeps the focus in the page when one gives way to another, as a page does to its form', () => {
    render(panel());
    fireEvent.click(screen.getByRole('button', { name: 'triage' }));
    const edit = screen.getByRole('button', { name: 'Edit' });
    edit.focus();
    fireEvent.click(edit);
    expect(screen.getByTestId('page')).toHaveTextContent('page of edit:triage');
    expect(screen.getByRole('button', { name: 'All crons' })).toHaveFocus();
  });

  beforeEach(() => {
    sessionStorage.clear();
    resetPages();
  });

  it('opens a page over the list and comes back to the same place, with the focus on its row', async () => {
    const user = userEvent.setup();
    render(panel());
    scrollTo(list(), 120);
    await user.click(screen.getByRole('button', { name: 'brief' }));
    expect(screen.getByTestId('page')).toHaveTextContent('page of brief');
    expect(list()).not.toBeVisible();
    // What a browser makes of a hidden list
    list().scrollTop = 0;
    await user.click(screen.getByRole('button', { name: 'All crons' }));
    expect(screen.queryByTestId('page')).toBeNull();
    expect(list()).toBeVisible();
    expect(list().scrollTop).toBe(120);
    expect(screen.getByRole('button', { name: 'brief' })).toHaveFocus();
  });

  it('takes the focus along when the keyboard opens a page, and leaves it alone after a press', async () => {
    const user = userEvent.setup();
    render(panel());
    screen.getByRole('button', { name: 'triage' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'All crons' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'triage' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'brief' }));
    expect(screen.getByRole('button', { name: 'All crons' })).not.toHaveFocus();
  });

  it('keeps the search and the open page while another tab is in view, and the page over a reload', async () => {
    const user = userEvent.setup();
    const { rerender, unmount } = render(panel());
    await user.type(screen.getByRole('searchbox', { name: 'Search crons' }), 'mail');
    await user.click(screen.getByRole('button', { name: 'triage' }));
    rerender(panel({ active: false }));
    rerender(panel());
    expect(screen.getByTestId('page')).toHaveTextContent('page of triage');
    await user.click(screen.getByRole('button', { name: 'All crons' }));
    expect(screen.getByRole('searchbox')).toHaveValue('mail');
    await user.click(screen.getByRole('button', { name: 'triage' }));
    unmount();
    resetPages();
    render(panel());
    expect(screen.getByTestId('page')).toHaveTextContent('page of triage');
  });

  it('shows a page beside the list when there is room for both, the first one until another is opened', async () => {
    const user = userEvent.setup();
    const { rerender } = render(panel({ wide: true }));
    expect(list()).toBeVisible();
    expect(screen.getByTestId('page')).toHaveTextContent('page of brief');
    await user.click(screen.getByRole('button', { name: 'triage' }));
    expect(screen.getByTestId('page')).toHaveTextContent('page of triage');
    expect(list()).toBeVisible();
    // Narrow again: the page that was opened stays, one that was only shown does not
    rerender(panel());
    expect(list()).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: 'All crons' }));
    expect(screen.queryByTestId('page')).toBeNull();
  });
});

describe('PanelSearch', () => {
  it('uses Escape to empty itself, and leaves it to others when it is empty', async () => {
    render(panel());
    const field = screen.getByRole('searchbox');
    fireEvent.change(field, { target: { value: 'mail' } });
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);
    expect(field).toHaveValue('');
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(true);
  });
});
