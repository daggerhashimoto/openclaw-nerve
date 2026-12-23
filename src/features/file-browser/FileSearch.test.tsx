/** Tests for the file search of the workspace panel, through the panel that hosts it. */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileTreePanel } from './FileTreePanel';
import { useFileTree } from './hooks/useFileTree';
import type { FileSearchAnswer, FileSearchResult } from './hooks/useFileSearch';

const settings = vi.hoisted(() => ({ showHiddenWorkspaceEntries: false }));
const gateway = vi.hoisted(() => ({ lacksFiles: false }));

vi.mock('./hooks/useFileTree', () => ({ useFileTree: vi.fn() }));
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => settings }));
vi.mock('@/lib/gatewayMethods', () => ({ useGatewayLacks: () => gateway.lacksFiles }));

type Payload = Partial<FileSearchAnswer> & { ok: boolean };

const tree = {
  entries: [
    { name: 'docs', path: 'docs', type: 'directory' as const, children: null },
    { name: 'README.md', path: 'README.md', type: 'file' as const },
  ],
  loading: false,
  error: null,
  expandedPaths: new Set<string>(),
  selectedPath: null as string | null,
  loadingPaths: new Set<string>(),
  workspaceInfo: null as ReturnType<typeof useFileTree>['workspaceInfo'],
  toggleDirectory: vi.fn(),
  selectFile: vi.fn(),
  refresh: vi.fn(),
  applyPathChange: vi.fn(),
  handleFileChange: vi.fn(),
  refreshOpenDirectories: vi.fn(),
  revealPath: vi.fn(async () => true),
};

const file = (path: string, ...matches: FileSearchResult['matches']): FileSearchResult => ({ path, type: 'file', matches });

function answer(results: FileSearchResult[], more: Partial<FileSearchAnswer> = {}): Payload {
  return { ok: true, scope: 'workspace', total: results.length, truncated: false, results, ...more };
}

let agent = 0;
/** What was last searched for is remembered per workspace, so every test has one of its own. */
let agentId = '';
let searches: Array<{ url: URL; signal: AbortSignal; reply: (payload: Payload, status?: number) => Promise<void>; fail: () => Promise<void> }>;
let posts: Array<{ url: string; body: Record<string, unknown> }>;
const onOpenFile = vi.fn();

function props(overrides: Partial<Parameters<typeof FileTreePanel>[0]> = {}) {
  return { workspaceAgentId: agentId, onOpenFile, onHide: vi.fn(), collapsed: false, ...overrides };
}

const field = () => screen.getByRole('textbox', { name: 'Search files and folders' });
const toggle = () => screen.getByRole('button', { name: 'Search files' });
const list = () => screen.queryByRole('list', { name: 'Search results' });
/** Each result as "name | folder", with what is marked in brackets. */
const rows = () => (list() ? within(list()!).getAllByRole('listitem') : []).map((item) => {
  const lines = [...item.querySelectorAll('button:first-of-type > span:last-child > span')];
  return lines.map((line) => [...line.childNodes].map((node) => (
    node.nodeName === 'MARK' ? `[${node.textContent}]` : node.textContent
  )).join('')).join(' | ');
});
const result = (name: string) => screen.getAllByRole('button').find((button) => button.title === name)!;

/** Lets the pause in typing pass. */
const pause = (ms = 120) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (target: Element, key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(target, { key, ...init });

function type(text: string) {
  fireEvent.change(field(), { target: { value: text } });
}

async function searchFor(text: string, payload: Payload) {
  type(text);
  await pause();
  await searches.at(-1)!.reply(payload);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.clearAllMocks();
  agentId = `agent-${++agent}`;
  settings.showHiddenWorkspaceEntries = false;
  gateway.lacksFiles = false;
  searches = [];
  posts = [];
  vi.mocked(useFileTree).mockReturnValue(tree as unknown as ReturnType<typeof useFileTree>);
  vi.stubGlobal('fetch', vi.fn((input: string, init: RequestInit) => {
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ url: input, body });
      const to = body.newName ? `docs/${String(body.newName)}` : `.trash/${String(body.path)}`;
      return Promise.resolve(new Response(JSON.stringify({ ok: true, from: body.path, to })));
    }
    return new Promise<Response>((resolve, reject) => {
      const settle = (finish: () => void) => act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
      searches.push({
        url: new URL(input, 'http://nerve'),
        signal: init.signal!,
        reply: (payload, status = 200) => settle(() => resolve(new Response(JSON.stringify(payload), { status }))),
        fail: () => settle(() => reject(new TypeError('Failed to fetch'))),
      });
    });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('file search in the workspace panel', () => {
  it('opens under the header with the cursor in it, over an unchanged tree, and closes again', () => {
    render(<FileTreePanel {...props()} />);
    expect(screen.queryByRole('search')).toBeNull();
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle());
    expect(field()).toHaveFocus();
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('tree')).toBeVisible();
    expect(screen.getByText('docs')).toBeInTheDocument();

    for (const close of [
      () => press(field(), 'Escape'),
      () => fireEvent.click(screen.getByRole('button', { name: 'Close search' })),
      () => fireEvent.click(toggle()),
    ]) {
      if (!screen.queryByRole('search')) fireEvent.click(toggle());
      close();
      expect(screen.queryByRole('search')).toBeNull();
      expect(toggle()).toHaveFocus();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('searches once typing pauses and lists name, folder and what matched', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    type('re');
    await pause(119);
    type(' readme docs ');
    await pause(119);
    expect(searches).toHaveLength(0);
    // Nothing found yet, so the tree is still there.
    expect(screen.getByText('docs').closest('.invisible')).toBeNull();
    await pause(1);
    expect(searches).toHaveLength(1);
    expect(searches[0].url.pathname).toBe('/api/files/search');
    expect(Object.fromEntries(searches[0].url.searchParams)).toEqual({ agentId, q: 'readme docs' });

    await searches[0].reply(answer([
      file('README.md', [0, 6]),
      { path: 'docs/readme', type: 'directory', matches: [[0, 4], [5, 11]] },
      file('docs/my-readme.md', [0, 4], [8, 14]),
      file('docs/readme/a.md', [0, 7]),
    ]));
    expect(rows()).toEqual([
      '[README].md', '[readme] | [docs]', 'my-[readme].md | [docs]', 'a.md | [docs/re]adme',
    ]);
    expect(screen.getByRole('tree', { hidden: true }).closest('.invisible')).not.toBeNull();
    expect(within(screen.getByRole('search')).getByRole('status')).toHaveTextContent('4 results');
  });

  it('keeps the results while the next search runs, and never shows an answer to an older text', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('read', answer([file('read.md', [0, 4])]));
    type('readm');
    await pause();
    expect(rows()).toEqual(['[read].md']);
    type('readme');
    expect(searches[1].signal.aborted).toBe(true);
    await pause();
    await searches[1].reply(answer([file('readm.md', [0, 5])]));
    expect(rows()).toEqual(['[read].md']);
    await searches[2].reply(answer([file('readme.md', [0, 6])]));
    expect(rows()).toEqual(['[readme].md']);
  });

  it('starts at the top for another text, and stays where it is for the same one', async () => {
    const { container } = render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('read', answer([file('read.md')]));
    const scroller = container.querySelector('.absolute.inset-0')!;
    scroller.scrollTop = 50;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh files' }));
    await pause();
    await searches[1].reply(answer([file('read.md'), file('readme.md')]));
    expect(scroller.scrollTop).toBe(50);
    type('readm');
    expect(scroller.scrollTop).toBe(0);
  });

  it('goes back to the tree when the text is removed', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('read', answer([file('read.md', [0, 4])]));
    type('  ');
    expect(list()).toBeNull();
    expect(screen.getByRole('tree')).toBeInTheDocument();
    await pause(1_000);
    expect(searches).toHaveLength(1);
    // A new search does not start with the results of the old one.
    type('x');
    expect(list()).toBeNull();
  });

  it('opens a result with one click, shows it in the tree too, and stays open for the next one', async () => {
    vi.mocked(useFileTree).mockReturnValue({ ...tree, selectedPath: 'docs/API.md' } as unknown as ReturnType<typeof useFileTree>);
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('api', answer([file('docs/API.md', [5, 8]), file('shot-api.png', [5, 8]), file('b.md')]));
    fireEvent.click(result('docs/API.md'));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith('docs/API.md', { reveal: true });
    expect(rows()).toHaveLength(3);
    expect(result('docs/API.md').closest('li')).toHaveAttribute('data-picked');
    expect(result('b.md').closest('li')).not.toHaveAttribute('data-picked');
  });

  it.each([
    ['a folder', { path: 'docs/guides', type: 'directory', matches: [] }],
    ['a file without a viewer', { path: 'docs/old.zip', type: 'file', binary: true, matches: [] }],
  ] satisfies Array<[string, FileSearchResult]>)('shows %s in the tree', async (_, found) => {
    const onUserSelect = vi.fn();
    render(<FileTreePanel {...props({ onUserSelect })} />);
    fireEvent.click(toggle());
    await searchFor('docs', answer([found]));
    // Dimmed as in the tree, for a file that does not open.
    expect(result(found.path).classList.contains('opacity-50')).toBe(found.type === 'file');
    await act(async () => { fireEvent.click(result(found.path)); });
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onUserSelect).toHaveBeenCalledTimes(1);
    expect(tree.revealPath).toHaveBeenCalledExactlyOnceWith(found.path, found.type, agentId, { select: true });
    expect(screen.queryByRole('search')).toBeNull();
    expect(toggle()).toHaveFocus();
  });

  it('says when it could not show a folder', async () => {
    tree.revealPath.mockResolvedValueOnce(false);
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('docs', answer([{ path: 'docs/guides', type: 'directory', matches: [] }]));
    await act(async () => { fireEvent.click(result('docs/guides')); });
    expect(screen.getByText('Could not show guides in the tree')).toBeInTheDocument();
  });

  it('opens a picture although it is not text', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('shot', answer([{ ...file('shot.png'), binary: true }]));
    fireEvent.click(result('shot.png'));
    expect(onOpenFile).toHaveBeenCalledWith('shot.png', { reveal: true });
  });

  describe('Enter', () => {
    it('opens the best result', async () => {
      render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      press(field(), 'Enter');
      await searchFor('api', answer([file('api.md'), file('docs/api.md')]));
      expect(onOpenFile).not.toHaveBeenCalled();
      press(field(), 'Enter', { isComposing: true });
      // Safari sends the Enter that accepts a suggestion after the composition has ended.
      press(field(), 'Enter', { keyCode: 229 });
      expect(onOpenFile).not.toHaveBeenCalled();
      press(field(), 'Enter');
      expect(onOpenFile).toHaveBeenCalledExactlyOnceWith('api.md', { reveal: true });
    });

    it('waits for the answer to what was typed instead of opening an older result', async () => {
      render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      await searchFor('api', answer([file('api.md')]));
      type('apis');
      press(field(), 'Enter');
      await pause();
      expect(onOpenFile).not.toHaveBeenCalled();
      await searches[1].reply(answer([file('apis.md')]));
      expect(onOpenFile).toHaveBeenCalledExactlyOnceWith('apis.md', { reveal: true });
      // Once: the next answer opens nothing by itself.
      fireEvent.click(screen.getByRole('button', { name: 'Refresh files' }));
      await pause();
      await searches[2].reply(answer([file('apis-2.md')]));
      expect(rows()).toEqual(['apis-2.md']);
      expect(onOpenFile).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['typing goes on', () => type('apisx')],
      ['the field loses the cursor', () => fireEvent.blur(field())],
    ])('opens nothing when %s before the answer', async (_, happen) => {
      render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      type('apis');
      press(field(), 'Enter');
      happen();
      await pause();
      await searches.at(-1)!.reply(answer([file('apis.md')]));
      expect(rows()).toEqual(['apis.md']);
      expect(onOpenFile).not.toHaveBeenCalled();
    });

    it('only puts the keyboard away on a touch screen', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
      render(<FileTreePanel {...props({ isCompactLayout: true })} />);
      fireEvent.click(toggle());
      await searchFor('api', answer([file('api.md')]));
      press(field(), 'Enter');
      expect(field()).not.toHaveFocus();
      expect(onOpenFile).not.toHaveBeenCalled();

      field().focus();
      fireEvent.touchMove(list()!);
      expect(field()).not.toHaveFocus();
    });
  });

  it('moves through the results with the arrow keys and types on from anywhere', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('md', answer([file('a.md'), file('b.md'), file('c.md')]));
    press(field(), 'ArrowDown');
    expect(result('a.md')).toHaveFocus();
    press(result('a.md'), 'ArrowDown');
    expect(result('b.md')).toHaveFocus();
    press(result('b.md'), 'End');
    expect(result('c.md')).toHaveFocus();
    press(result('c.md'), 'ArrowDown');
    expect(result('c.md')).toHaveFocus();
    press(result('c.md'), 'Home');
    expect(result('a.md')).toHaveFocus();
    press(result('a.md'), 'ArrowUp');
    expect(field()).toHaveFocus();

    for (const key of ['x', 'Backspace']) {
      result('b.md').focus();
      // Not used up, so the letter lands in the field that has the focus by then.
      expect(press(result('b.md'), key)).toBe(true);
      expect(field()).toHaveFocus();
    }
    for (const [key, init] of [[' ', {}], ['Tab', {}], ['c', { ctrlKey: true }], ['c', { metaKey: true }]] as const) {
      result('b.md').focus();
      press(result('b.md'), key, init);
      expect(result('b.md')).toHaveFocus();
    }
    expect(press(result('b.md'), 'Escape')).toBe(false);
    expect(screen.queryByRole('search')).toBeNull();
  });

  describe('Escape', () => {
    const isOpen = () => screen.queryByRole('search') !== null;

    it('is kept from the app, which would stop a running reply', () => {
      render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      // An input method drops its suggestion with it.
      expect(press(field(), 'Escape', { isComposing: true })).toBe(true);
      expect(isOpen()).toBe(true);
      expect(press(field(), 'Escape')).toBe(false);
      expect(isOpen()).toBe(false);
      expect(press(document.body, 'Escape')).toBe(true);
    });

    it('closes the search from the rest of the panel, and while nothing has the focus', async () => {
      render(<FileTreePanel {...props()} />);
      const refreshButton = screen.getByRole('button', { name: 'Refresh files' });
      for (const element of [refreshButton, screen.getByRole('treeitem', { name: /README/ }).querySelector<HTMLElement>('[tabindex]')!]) {
        fireEvent.click(toggle());
        element.focus();
        expect(press(element, 'Escape')).toBe(false);
        expect(isOpen()).toBe(false);
      }
      fireEvent.click(toggle());
      (document.activeElement as HTMLElement).blur();
      expect(press(document.body, 'Escape')).toBe(false);
      expect(isOpen()).toBe(false);
    });

    it('is left to the app from the chat, and while another view covers the panel', () => {
      const { container } = render(<><FileTreePanel {...props()} /><textarea aria-label="Message" /></>);
      fireEvent.click(toggle());
      screen.getByRole('textbox', { name: 'Message' }).focus();
      expect(press(screen.getByRole('textbox', { name: 'Message' }), 'Escape')).toBe(true);
      expect(isOpen()).toBe(true);

      field().focus();
      field().blur();
      (container.firstElementChild as HTMLElement).checkVisibility = () => false;
      expect(press(document.body, 'Escape')).toBe(true);
      expect(isOpen()).toBe(true);
    });
  });

  describe('the menu of a result', () => {
    async function openMenu(overrides: Parameters<typeof props>[0] = {}) {
      const view = render(<FileTreePanel {...props(overrides)} />);
      fireEvent.click(toggle());
      await searchFor('api', answer([file('docs/api.md'), file('docs/README.md')]));
      if (overrides.isCompactLayout) fireEvent.click(within(list()!).getByRole('button', { name: 'Open actions for api.md' }));
      else fireEvent.contextMenu(result('docs/api.md'));
      return view;
    }

    it.each([false, true])('adds it to the chat (phone layout: %s)', async (isCompactLayout) => {
      const onAddToChat = vi.fn();
      await openMenu({ isCompactLayout, onAddToChat, addToChatEnabled: true });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add to chat' }));
      expect(onAddToChat).toHaveBeenCalledExactlyOnceWith('docs/api.md', 'file', agentId);
    });

    it('trashes it and searches again', async () => {
      await openMenu();
      const trash = screen.getByRole('menuitem', { name: 'Move to trash' });
      trash.focus();
      await act(async () => { fireEvent.click(trash); });
      expect(posts).toEqual([{ url: '/api/files/trash', body: { path: 'docs/api.md', agentId } }]);
      expect(tree.applyPathChange).toHaveBeenCalledWith('docs/api.md', '.trash/docs/api.md', agentId);
      await pause();
      expect(searches).toHaveLength(2);
      expect(searches[1].url.searchParams.get('fresh')).toBeNull();
      await searches[1].reply(answer([file('docs/README.md')]));
      expect(rows()).toEqual(['README.md | docs']);
      // The menu that had the focus handed it back. Escape still closes the search instead of stopping a reply.
      expect(field()).toHaveFocus();
      expect(press(field(), 'Escape')).toBe(false);
      expect(screen.queryByRole('search')).toBeNull();
    });

    it('renames it in place, with one field although the tree underneath has the file too', async () => {
      vi.mocked(useFileTree).mockReturnValue({
        ...tree, entries: [{ name: 'api.md', path: 'docs/api.md', type: 'file' }],
      } as unknown as ReturnType<typeof useFileTree>);
      await openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      const name = screen.getByDisplayValue('api.md');
      expect(list()).toContainElement(name);
      fireEvent.change(name, { target: { value: 'api-2.md' } });
      // The arrows move the cursor in the name, not the list.
      expect(press(name, 'ArrowDown')).toBe(true);
      expect(name).toHaveFocus();
      // An input method uses Enter and Escape for its own suggestions.
      press(name, 'Enter', { isComposing: true });
      press(name, 'Escape', { isComposing: true });
      expect(name).toHaveFocus();
      expect(posts).toEqual([]);
      await act(async () => { press(name, 'Enter'); });
      expect(posts).toEqual([{ url: '/api/files/rename', body: { path: 'docs/api.md', newName: 'api-2.md', agentId } }]);
      expect(field()).toHaveFocus();
      await pause();
      expect(searches).toHaveLength(2);
    });

    it('leaves the focus where the user put it to end a rename', async () => {
      const chat = document.body.appendChild(document.createElement('textarea'));
      await openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      await act(async () => { chat.focus(); });
      expect(posts).toHaveLength(1);
      expect(screen.queryByDisplayValue('api.md')).toBeNull();
      expect(chat).toHaveFocus();
      chat.remove();
    });

    it('leaves the keyboard of a phone closed when a rename ends', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
      await openMenu({ isCompactLayout: true });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      press(screen.getByDisplayValue('api.md'), 'Escape');
      expect(screen.queryByDisplayValue('api.md')).toBeNull();
      expect(field()).not.toHaveFocus();
    });

    it('closes the rename or the menu on Escape before the search', async () => {
      await openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      press(screen.getByDisplayValue('api.md'), 'Escape');
      expect(screen.queryByDisplayValue('api.md')).toBeNull();
      expect(rows()).toHaveLength(2);
      expect(field()).toHaveFocus();

      fireEvent.contextMenu(result('docs/api.md'));
      press(result('docs/api.md'), 'Escape');
      expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
      expect(rows()).toHaveLength(2);
      press(result('docs/api.md'), 'Escape');
      expect(screen.queryByRole('search')).toBeNull();
      expect(posts).toEqual([]);
    });
  });

  describe('what the list does not tell', () => {
    const notes = [
      ['nothing was found, with hidden files left out', answer([]), false,
        'No matching files or folders.Hidden files are left out. You can show them in Settings.'],
      ['nothing was found', answer([]), true, 'No matching files or folders.'],
      ['there are more', answer([file('a.md')], { total: 2_314 }), false,
        'Showing the best 1 of 2,314. Type more to narrow them down.'],
      ['the workspace is too large', answer([file('a.md')], { truncated: true }), false,
        'This workspace is too large to search all of it.'],
      ['the workspace is on the gateway', answer([file('a.md')], { scope: 'top-level' }), false,
        'Only the files at the top of this workspace can be searched.'],
    ] satisfies Array<[string, Payload, boolean, string]>;

    it.each(notes)('says that %s', async (_, payload, hiddenShown, text) => {
      settings.showHiddenWorkspaceEntries = hiddenShown;
      const { container } = render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      await searchFor('a', payload);
      expect(container.querySelector('.absolute.inset-0')).toHaveTextContent(text);
      expect(container.querySelector('.absolute.inset-0 > div:last-child')?.textContent).toBe(text);
    });

    it('says nothing when the list is everything', async () => {
      const { container } = render(<FileTreePanel {...props()} />);
      fireEvent.click(toggle());
      await searchFor('a', answer([file('a.md')]));
      expect(container.querySelector('.absolute.inset-0')?.textContent).toBe('a.md');
    });
  });

  it('says when the search failed and tries again', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    type('api');
    await pause();
    await searches[0].reply({ ok: false }, 503);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not search the workspace.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await pause();
    await searches[1].fail();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await pause();
    await searches[2].reply(answer([file('api.md')]));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(rows()).toEqual(['api.md']);
  });

  it('shows that it is searching only when that takes long', async () => {
    const { container } = render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    const status = () => within(screen.getByRole('search')).getByRole('status').textContent;
    const spins = () => container.querySelector('[role="search"][aria-busy="true"]') !== null;
    type('api');
    await pause(399);
    expect([status(), spins()]).toEqual(['', false]);
    await pause(1);
    expect([status(), spins()]).toEqual(['Searching', true]);
    await searches[0].reply(answer([file('api.md')]));
    expect([status(), spins()]).toEqual(['1 result', false]);

    type('api2');
    await pause(400);
    expect(spins()).toBe(true);
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(spins()).toBe(false);
  });

  it('searches the disk again on Refresh, once', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('api', answer([file('api.md')]));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh files' }));
    expect(tree.refresh).toHaveBeenCalledWith(agentId);
    await pause();
    expect(searches[1].url.searchParams.get('fresh')).toBe('true');
    expect(rows()).toEqual(['api.md']);
    await searches[1].reply(answer([file('api.md'), file('api-2.md')]));
    expect(rows()).toEqual(['api.md', 'api-2.md']);
    await searchFor('api-', answer([file('api-2.md')]));
    expect(searches[2].url.searchParams.get('fresh')).toBeNull();
  });

  it('follows the setting that shows hidden files', async () => {
    const view = render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('env', answer([]));
    settings.showHiddenWorkspaceEntries = true;
    view.rerender(<FileTreePanel {...props()} />);
    await pause();
    expect(Object.fromEntries(searches[1].url.searchParams)).toEqual({ agentId, q: 'env', showHidden: 'true' });
  });

  it('closes with the panel and with the workspace, and opens again with what was last searched there', async () => {
    const view = render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    await searchFor('api', answer([file('api.md')]));

    view.rerender(<FileTreePanel {...props({ collapsed: true })} />);
    view.rerender(<FileTreePanel {...props()} />);
    expect(screen.queryByRole('search')).toBeNull();
    expect(list()).toBeNull();

    fireEvent.click(toggle());
    expect(field()).toHaveValue('api');
    expect([(field() as HTMLInputElement).selectionStart, (field() as HTMLInputElement).selectionEnd]).toEqual([0, 3]);
    await pause();
    await searches[1].reply(answer([file('api.md')]));
    expect(rows()).toEqual(['api.md']);

    view.rerender(<FileTreePanel {...props({ workspaceAgentId: `${agentId}-other` })} />);
    expect(screen.queryByRole('search')).toBeNull();
    fireEvent.click(toggle());
    expect(field()).toHaveValue('');
    view.unmount();

    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    expect(field()).toHaveValue('api');
  });

  it('is not offered when the gateway cannot list the files', () => {
    gateway.lacksFiles = true;
    const view = render(<FileTreePanel {...props()} />);
    expect(toggle()).toBeInTheDocument();
    vi.mocked(useFileTree).mockReturnValue({
      ...tree, workspaceInfo: { isCustomWorkspace: false, rootPath: '/x', remoteWorkspace: true },
    } as unknown as ReturnType<typeof useFileTree>);
    view.rerender(<FileTreePanel {...props()} />);
    expect(screen.queryByRole('button', { name: 'Search files' })).toBeNull();
  });

  it('leaves the focus alone when a rename in the tree ends', async () => {
    render(<FileTreePanel {...props()} />);
    fireEvent.click(toggle());
    fireEvent.contextMenu(screen.getByText('README.md'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    press(screen.getByDisplayValue('README.md'), 'Escape');
    expect(field()).not.toHaveFocus();
  });

  describe('the tree scrolls to what it is asked to show', () => {
    // Rows of 30, a third of the 300px above the row.
    const shown = 50 * 30 - 100;

    async function renderScrolledAway() {
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
      const entries = Array.from({ length: 100 }, (_, index) => (
        { name: `entry-${index}`, path: `entry-${index}`, type: 'directory' as const, children: null }
      ));
      vi.mocked(useFileTree).mockReturnValue({ ...tree, entries, selectedPath: 'entry-50' } as unknown as ReturnType<typeof useFileTree>);
      const view = render(<FileTreePanel {...props()} />);
      const scroller = screen.getByRole('tree');
      expect(scroller.scrollTop).toBe(shown);
      scroller.scrollTop = 0;
      return { scroller, view };
    }

    it('but stays where it is when the search bar takes some of its height', async () => {
      const { scroller } = await renderScrolledAway();
      fireEvent.click(toggle());
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(272);
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(scroller.scrollTop).toBe(0);
    });

    it('for a folder that was selected already', async () => {
      const { scroller } = await renderScrolledAway();
      fireEvent.click(toggle());
      await searchFor('entry-50', answer([{ path: 'entry-50', type: 'directory', matches: [] }]));
      await act(async () => { fireEvent.click(result('entry-50')); });
      expect(scroller.scrollTop).toBe(shown);
    });

    it('for a file that was selected already, but not for a folder from a link, which is not selected', async () => {
      const { scroller, view } = await renderScrolledAway();
      const onRevealHandled = vi.fn();
      const request = (id: number, kind: 'file' | 'directory') => act(async () => {
        view.rerender(<FileTreePanel {...props({ revealRequest: { id, path: 'entry-50', kind, agentId }, onRevealHandled })} />);
      });
      await request(1, 'directory');
      expect(scroller.scrollTop).toBe(0);
      await request(2, 'file');
      expect(scroller.scrollTop).toBe(shown);
      expect(onRevealHandled.mock.calls).toEqual([[1], [2]]);
    });
  });
});
