import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { writePersistedDraft } from '@/features/workspace/persistedDrafts';
import { MemoryEditor } from './MemoryEditor';

type FetchResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown, status = 200): FetchResponse {
  return {
    ok: status < 400,
    status,
    json: async () => data,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const CHANGED = 'Section changed since you opened it';

describe('MemoryEditor', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('ignores a stale section load from the previous agent', async () => {
    const alphaLoad = deferred<FetchResponse>();
    const bravoLoad = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/memories/section?title=Project&agentId=alpha') return alphaLoad.promise;
      if (url === '/api/memories/section?title=Project&agentId=bravo') return bravoLoad.promise;
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const onSave = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <MemoryEditor agentId="alpha" title="Project" onSave={onSave} onCancel={onCancel} />,
    );

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories/section?title=Project&agentId=alpha', expect.any(Object));
    });

    rerender(
      <MemoryEditor agentId="bravo" title="Project" onSave={onSave} onCancel={onCancel} />,
    );

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/memories/section?title=Project&agentId=bravo', expect.any(Object));
    });

    await act(async () => {
      bravoLoad.resolve(jsonResponse({ ok: true, content: 'bravo memory' }));
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Edit Project')).toHaveValue('bravo memory');
    });

    await act(async () => {
      alphaLoad.resolve(jsonResponse({ ok: true, content: 'alpha memory' }));
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Edit Project')).toHaveValue('bravo memory');
    });
  });

  it('saves with the section text it loaded as baseContent', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const putBodies: unknown[] = [];

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ ok: true, result: { updated: true } }));
      }
      if (String(input) === '/api/memories/section?title=Project&agentId=alpha') {
        return Promise.resolve(jsonResponse({ ok: true, content: '- First' }));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }) as typeof globalThis.fetch;

    render(<MemoryEditor agentId="alpha" title="Project" onSave={onSave} onCancel={vi.fn()} />);

    const editor = await screen.findByLabelText('Edit Project');
    await user.type(editor, ' edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(putBodies).toEqual([
      { title: 'Project', content: '- First edited', agentId: 'alpha', baseContent: '- First' },
    ]);
  });

  it('shows that the section changed and reloads it on request', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const putBodies: Array<{ content: string; baseContent?: string }> = [];
    let loads = 0;

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        // The first save meets the agent's new bullet; the one after Reload goes through
        return Promise.resolve(putBodies.length === 1
          ? jsonResponse({ ok: false, error: CHANGED }, 409)
          : jsonResponse({ ok: true, result: { updated: true } }));
      }
      if (String(input) === '/api/memories/section?title=Project&agentId=alpha') {
        loads += 1;
        return Promise.resolve(jsonResponse({
          ok: true,
          content: loads === 1 ? '- First' : '- First\n- Added by the agent',
        }));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }) as typeof globalThis.fetch;

    render(<MemoryEditor agentId="alpha" title="Project" onSave={onSave} onCancel={vi.fn()} />);

    await user.type(await screen.findByLabelText('Edit Project'), ' edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Reload' }));

    // The editor shows the section as it is now, not the operator's text or the stored draft
    await waitFor(() => {
      expect(screen.getByLabelText('Edit Project')).toHaveValue('- First\n- Added by the agent');
    });
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    // The next save builds on the reloaded text
    await user.type(screen.getByLabelText('Edit Project'), ' (checked)');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(putBodies[1]).toMatchObject({
      content: '- First\n- Added by the agent (checked)',
      baseContent: '- First\n- Added by the agent',
    });
  });

  it('saves a restored draft against the text it was written on, so an old draft cannot overwrite newer lines', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const putBodies: Array<{ content: string; baseContent?: string }> = [];

    writePersistedDraft('memory-editor:root:Project', 'alpha', {
      content: '- First edited',
      originalContent: '- First',
    });

    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ ok: false, error: CHANGED }, 409));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }) as typeof globalThis.fetch;

    render(<MemoryEditor agentId="alpha" title="Project" onSave={onSave} onCancel={vi.fn()} />);

    expect(await screen.findByLabelText('Edit Project')).toHaveValue('- First edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    expect(putBodies).toEqual([expect.objectContaining({ content: '- First edited', baseContent: '- First' })]);
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Edit Project')).toHaveValue('- First edited');
  });
});
