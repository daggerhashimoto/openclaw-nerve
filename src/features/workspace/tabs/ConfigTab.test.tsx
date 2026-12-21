import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfigTab } from './ConfigTab';
import { createChatPathLinksTemplate } from '@/features/chat/chatPathLinks';

type FetchResponse = {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown, init: { ok?: boolean; status?: number } = {}): FetchResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => data,
  };
}

describe('ConfigTab', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    localStorage.clear();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('keeps an empty persisted draft while the file is still loading', async () => {
    const { writePersistedDraft, readPersistedDraft } = await import('../persistedDrafts');
    writePersistedDraft('config-editor:soul', 'alpha', '');
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof globalThis.fetch;

    render(<ConfigTab agentId="alpha" />);

    expect(await screen.findByRole('textbox')).toHaveValue('');
    expect(readPersistedDraft<string>('config-editor:soul', 'alpha')).toBe('');
  });

  it('keeps Markdown markers and whitespace identical between the reader and editor', async () => {
    const user = userEvent.setup();
    const content = '# Agreement\n\n## Handoff\n    1. Test   the preview.\n';
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true, content }));
    render(<ConfigTab agentId="alpha" />);
    const reader = await screen.findByLabelText('SOUL.md');
    expect(reader.textContent).toBe(content);
    await user.click(screen.getByTitle('Edit'));
    expect(await screen.findByRole('textbox')).toHaveValue(content);
  });

  it('preserves an unsaved config draft per agent across top-level agent switches', async () => {
    const user = userEvent.setup();

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
        return Promise.resolve(jsonResponse({ ok: true, content: 'alpha soul' }));
      }
      if (!init?.method && url === '/api/workspace/soul?agentId=bravo') {
        return Promise.resolve(jsonResponse({ ok: true, content: 'bravo soul' }));
      }

      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { rerender } = render(<ConfigTab agentId="alpha" />);

    await waitFor(() => {
      expect(screen.getByText('alpha soul')).toBeInTheDocument();
    });

    await user.click(screen.getByTitle('Edit'));

    const editor = await screen.findByRole('textbox');
    expect(editor).toHaveValue('alpha soul');

    await user.type(editor, ' draft');
    expect(editor).toHaveValue('alpha soul draft');

    rerender(<ConfigTab agentId="bravo" />);

    await waitFor(() => {
      expect(screen.getByText('bravo soul')).toBeInTheDocument();
    });
    expect(screen.queryByDisplayValue('alpha soul draft')).not.toBeInTheDocument();

    rerender(<ConfigTab agentId="alpha" />);

    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('alpha soul draft');
    });
  });

  it('offers Retry on failed reads and only offers Create for an explicit missing file', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: 'Gateway timeout' }, { ok: false, status: 502 }))
      .mockResolvedValueOnce(jsonResponse(null, { ok: false, status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 }));
    render(<ConfigTab agentId="alpha" />);
    for (const message of ['Gateway timeout', 'Failed to load']) {
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /create/i })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Retry' }));
    }
    expect(await screen.findByRole('button', { name: /create soul/i })).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it('does not suggest creating or retrying a file this gateway cannot serve', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({
      ok: false, code: 'UNSUPPORTED_FILE', error: 'This gateway does not support SOUL.md.',
    }, { ok: false, status: 404 }));
    render(<ConfigTab agentId="alpha" />);
    expect(await screen.findByText('This gateway does not support SOUL.md.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create|retry|edit/i })).toBeNull();
  });

  it('creates CHAT_PATH_LINKS.json with the shared template seeded from browser/workspace context', async () => {
    const user = userEvent.setup();
    let putBody: string | undefined;

    Object.defineProperty(window.navigator, 'platform', {
      configurable: true,
      value: 'Linux x86_64',
    });

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
        return Promise.resolve(jsonResponse({ ok: true, content: 'alpha soul' }));
      }
      if (!init?.method && url === '/api/workspace/chatPathLinks?agentId=alpha') {
        return Promise.resolve(jsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 }));
      }
      if (!init?.method && url === '/api/files/tree?depth=1&agentId=alpha') {
        return Promise.resolve(jsonResponse({
          ok: true,
          entries: [],
          workspaceInfo: {
            isCustomWorkspace: false,
            rootPath: '/home/derrick/.openclaw/workspace',
          },
        }));
      }
      if (init?.method === 'PUT' && url === '/api/workspace/chatPathLinks') {
        putBody = String(init.body);
        return Promise.resolve(jsonResponse({ ok: true }));
      }

      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    render(<ConfigTab agentId="alpha" />);

    await waitFor(() => {
      expect(screen.getByText('alpha soul')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /select config file/i }));
    await user.click(await screen.findByRole('option', { name: 'CHAT_PATH_LINKS.json' }));

    expect(await screen.findByText('File does not exist yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create chat_path_links\.json/i }));

    expect(await screen.findByText('File created')).toBeInTheDocument();
    expect(putBody).toBeDefined();

    expect(putBody).toBe(JSON.stringify({
      content: createChatPathLinksTemplate({
        platform: 'linux',
        workspaceRoot: '/home/derrick/.openclaw/workspace',
      }),
      agentId: 'alpha',
    }));
  });

  describe('the unsaved changes guard', () => {
    function mockTwoFiles() {
      globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
          return Promise.resolve(jsonResponse({ ok: true, content: 'old soul' }));
        }
        if (!init?.method && url === '/api/workspace/identity?agentId=alpha') {
          return Promise.resolve(jsonResponse({ ok: true, content: 'identity text' }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof globalThis.fetch;
    }

    async function pickIdentity(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole('button', { name: /select config file/i }));
      await user.click(await screen.findByRole('option', { name: 'IDENTITY.md' }));
    }

    function fireBeforeUnload() {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }

    it('switches files without asking when the open editor holds no change', async () => {
      const user = userEvent.setup();
      mockTwoFiles();
      render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      expect(await screen.findByRole('textbox')).toHaveValue('old soul');

      await pickIdentity(user);

      expect(await screen.findByText('identity text')).toBeInTheDocument();
      expect(screen.queryByText(/discard and switch files/i)).not.toBeInTheDocument();
    });

    it('treats typing that was undone as no change', async () => {
      const user = userEvent.setup();
      mockTwoFiles();
      render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      const editor = await screen.findByRole('textbox');
      await user.type(editor, 'x');
      await user.type(editor, '{Backspace}');
      expect(editor).toHaveValue('old soul');

      await pickIdentity(user);

      expect(await screen.findByText('identity text')).toBeInTheDocument();
      expect(screen.queryByText(/discard and switch files/i)).not.toBeInTheDocument();
    });

    it('still asks before a switch drops an edit that changed the text', async () => {
      const user = userEvent.setup();
      mockTwoFiles();
      render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      await user.type(await screen.findByRole('textbox'), ' mine');

      await pickIdentity(user);

      expect(await screen.findByText(/discard and switch files/i)).toBeInTheDocument();
      expect(screen.queryByText('identity text')).not.toBeInTheDocument();
    });

    it('blocks leaving the page only while the text differs from the file', async () => {
      const user = userEvent.setup();
      mockTwoFiles();
      render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();
      expect(fireBeforeUnload()).toBe(false);

      await user.click(screen.getByTitle('Edit'));
      const editor = await screen.findByRole('textbox');
      expect(fireBeforeUnload()).toBe(false);

      await user.type(editor, ' mine');
      expect(fireBeforeUnload()).toBe(true);

      await user.click(screen.getByRole('button', { name: /cancel/i }));
      expect(fireBeforeUnload()).toBe(false);
    });
  });

  describe('when the agent changes the file on disk', () => {
    function mockSoulDisk(initial: string) {
      const disk = { soul: initial };
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url.startsWith('/api/workspace/soul?')) {
          return Promise.resolve(jsonResponse({ ok: true, content: disk.soul }));
        }
        if (init?.method === 'PUT' && url === '/api/workspace/soul') {
          return Promise.resolve(jsonResponse({ ok: true }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
      return { disk, fetchMock };
    }

    const soulLoads = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls.filter(([url, init]) => !(init as RequestInit | undefined)?.method && String(url).startsWith('/api/workspace/soul?')).length;

    it('shows the new text when SOUL.md changes and the tab is not editing', async () => {
      const { disk } = mockSoulDisk('old soul');
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      disk.soul = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);

      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();
    });

    it('shows the new SOUL.md when its change lands together with another file\'s', async () => {
      const { disk } = mockSoulDisk('old soul');
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      disk.soul = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[
        { path: 'SOUL.md', agentId: 'alpha', sequence: 1 },
        { path: 'notes/today.md', agentId: 'alpha', sequence: 2 },
      ]} />);

      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();
    });

    it('ignores changes to another file or another agent', async () => {
      const { fetchMock } = mockSoulDisk('old soul');
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();
      expect(soulLoads(fetchMock)).toBe(1);

      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'IDENTITY.md', agentId: 'alpha', sequence: 1 }]} />);
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'bravo', sequence: 2 }]} />);
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'notes/SOUL.md', agentId: 'alpha', sequence: 3 }]} />);

      expect(soulLoads(fetchMock)).toBe(1);
    });

    it('leaves an open edit alone, then shows the new text after Cancel', async () => {
      const user = userEvent.setup();
      const { disk } = mockSoulDisk('old soul');
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      const editor = await screen.findByRole('textbox');
      await user.type(editor, ' mine');

      disk.soul = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);

      expect(screen.getByRole('textbox')).toHaveValue('old soul mine');

      await user.click(screen.getByRole('button', { name: /cancel/i }));
      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      expect(await screen.findByRole('textbox')).toHaveValue('agent rewrote soul');
    });

    it('does not reload a mounted tab for an event it already holds', async () => {
      const { fetchMock } = mockSoulDisk('old soul');
      render(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 4 }]} />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      expect(soulLoads(fetchMock)).toBe(1);
    });

    it('still reports File created when the change event of its own write arrives before the save returns', async () => {
      const user = userEvent.setup();
      let resolvePut: (() => void) | undefined;
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
          return Promise.resolve(jsonResponse({ ok: false, error: 'File not found' }, { ok: false, status: 404 }));
        }
        if (init?.method === 'PUT' && url === '/api/workspace/soul') {
          return new Promise<FetchResponse>((resolve) => {
            resolvePut = () => resolve(jsonResponse({ ok: true }));
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const { rerender } = render(<ConfigTab agentId="alpha" />);
      await user.click(await screen.findByRole('button', { name: /create soul\.md/i }));
      await waitFor(() => expect(resolvePut).toBeDefined());

      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);
      resolvePut?.();

      expect(await screen.findByText('File created')).toBeInTheDocument();
    });

    it('still reloads the file after Cancel when a change to another file arrived in between', async () => {
      const user = userEvent.setup();
      const { disk } = mockSoulDisk('old soul');
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      await screen.findByRole('textbox');

      disk.soul = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'IDENTITY.md', agentId: 'alpha', sequence: 2 }]} />);

      await user.click(screen.getByRole('button', { name: /cancel/i }));
      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();
    });

    it('drops a remembered reload when the operator moves to another file', async () => {
      const user = userEvent.setup();
      const { fetchMock } = mockSoulDisk('old soul');
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input: string | URL | Request, init?: RequestInit) => {
        if (!init?.method && String(input) === '/api/workspace/identity?agentId=alpha') {
          return Promise.resolve(jsonResponse({ ok: true, content: 'identity text' }));
        }
        return base(input, init);
      });
      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      await user.click(screen.getByTitle('Edit'));
      await user.type(await screen.findByRole('textbox'), ' mine');
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);

      await user.click(screen.getByRole('button', { name: /select config file/i }));
      await user.click(await screen.findByRole('option', { name: 'IDENTITY.md' }));
      await user.click(await screen.findByRole('button', { name: /discard/i }));
      expect(await screen.findByText('identity text')).toBeInTheDocument();
      const soulLoadsBefore = soulLoads(fetchMock);

      await user.click(screen.getByRole('button', { name: /select config file/i }));
      await user.click(await screen.findByRole('option', { name: 'SOUL.md' }));
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      // one load for picking the file, none left over from the change seen while editing
      expect(soulLoads(fetchMock) - soulLoadsBefore).toBe(1);
    });

    it('keeps Edit off while the reload runs, then edits the new text', async () => {
      const user = userEvent.setup();
      let disk = 'old soul';
      let releaseReload: (() => void) | undefined;
      let loads = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
          loads += 1;
          if (loads === 1) return Promise.resolve(jsonResponse({ ok: true, content: disk }));
          return new Promise<FetchResponse>((resolve) => {
            releaseReload = () => resolve(jsonResponse({ ok: true, content: disk }));
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as unknown as typeof globalThis.fetch;

      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();
      expect(screen.getByTitle('Edit')).toBeEnabled();

      disk = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);

      await waitFor(() => expect(releaseReload).toBeDefined());
      expect(screen.getByText('old soul')).toBeInTheDocument();
      expect(screen.getByTitle('Edit')).toBeDisabled();

      releaseReload?.();
      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTitle('Edit')).toBeEnabled());

      await user.click(screen.getByTitle('Edit'));
      expect(await screen.findByRole('textbox')).toHaveValue('agent rewrote soul');
    });

    it('keeps Edit off after a failed reload until a refresh succeeds', async () => {
      const user = userEvent.setup();
      let disk = 'old soul';
      let loads = 0;
      globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url === '/api/workspace/soul?agentId=alpha') {
          loads += 1;
          if (loads === 2) return Promise.resolve(jsonResponse({ ok: false, error: 'Failed to load' }, { ok: false, status: 500 }));
          return Promise.resolve(jsonResponse({ ok: true, content: disk }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as unknown as typeof globalThis.fetch;

      const { rerender } = render(<ConfigTab agentId="alpha" />);
      expect(await screen.findByText('old soul')).toBeInTheDocument();

      disk = 'agent rewrote soul';
      rerender(<ConfigTab agentId="alpha" fileChanges={[{ path: 'SOUL.md', agentId: 'alpha', sequence: 1 }]} />);

      expect(await screen.findByText('Failed to load')).toBeInTheDocument();
      expect(screen.getByText('old soul')).toBeInTheDocument();
      expect(screen.getByTitle('Edit')).toBeDisabled();

      await user.click(screen.getByRole('button', { name: /refresh file/i }));
      expect(await screen.findByText('agent rewrote soul')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTitle('Edit')).toBeEnabled());

      await user.click(screen.getByTitle('Edit'));
      expect(await screen.findByRole('textbox')).toHaveValue('agent rewrote soul');
    });
  });
});
