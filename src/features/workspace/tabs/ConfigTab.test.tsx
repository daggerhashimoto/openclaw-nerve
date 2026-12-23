import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatPathLinksTemplate } from '@/features/chat/chatPathLinks';
import type { FileTreeChangeEvent } from '@/features/file-browser';
import { loadMarkdown } from '../config/loadMarkdown';
import { resetTextDrafts } from '../editor';
import { openEditor, stubTextLayout, typeInto } from '../editor/editorTesting';
import { loadTextEditor } from '../editor/loadTextEditor';
import { resetSkills } from '../hooks/useSkills';
import { resetWorkspaceFiles } from '../hooks/useWorkspaceFiles';
import { PanelContext, ShownContext, type PanelValue } from '../panel/panelContext';
import { resetPages } from '../panel/panelPages';
import { readPersistedDraft, writePersistedDraft } from '../persistedDrafts';
import { CONFIG_FILES } from './configFiles';
import { ConfigTab } from './ConfigTab';

const AGENTS = [{ id: 'alpha', name: 'Alpha', letters: 'A' }, { id: 'bravo', name: 'Bravo', letters: 'B' }];
const atWork = vi.hoisted(() => ({ agent: '' }));
const agentList = vi.hoisted(() => ({ complete: true }));
vi.mock('@/features/sessions/useAgents', () => ({ useAgents: () => AGENTS, useAgentsKnown: () => agentList.complete }));
vi.mock('@/features/sessions/useAgentAtWork', () => ({ useAgentAtWork: (agent: string) => atWork.agent === agent }));
vi.mock('@/features/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));

const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;

interface Save { path: string; content: string; expectedMtime?: number | null; agentId: string }

/** The files of both agents on a server that compares versions. */
function mockServer(files: Record<string, string>) {
  const disk = new Map(Object.entries(files).map(([path, text]) => [path, { text, mtime: 1000 }]));
  let clock = 1000;
  const saves: Save[] = [];
  const reads: string[] = [];
  let answer: (request: { path: string; method: string }) => Response | Promise<Response> | undefined = () => undefined;
  const nameOf = (key: string) => CONFIG_FILES.find((file) => file.key === key)!.name;

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://nerve.test');
    const agent = url.searchParams.get('agentId') ?? '';
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/workspace') {
      return json({ ok: true, files: CONFIG_FILES.map(({ key, name }) => ({ key, filename: name, exists: disk.has(`${agent}/${name}`) })) });
    }
    if (url.pathname === '/api/skills') return await answer({ path: url.pathname, method }) ?? json({ ok: true, skills: [] });
    if (url.pathname === '/api/files/tree') return json({ ok: true, entries: [], workspaceInfo: { rootPath: '/home/somebody/.openclaw/workspace' } });
    const key = /^\/api\/workspace\/(\w+)$/.exec(url.pathname)?.[1];
    if (!key) throw new Error(`Unexpected fetch: ${method} ${url}`);
    if (method === 'GET') {
      const path = `${agent}/${nameOf(key)}`;
      reads.push(path);
      const other = await answer({ path, method });
      if (other) return other;
      const file = disk.get(path);
      return file ? json({ ok: true, content: file.text, mtime: file.mtime }) : json({ ok: false, error: 'File not found' }, 404);
    }
    const body = JSON.parse(String(init?.body)) as Omit<Save, 'path'>;
    const path = `${body.agentId}/${nameOf(key)}`;
    saves.push({ path, ...body });
    const file = disk.get(path);
    let response: Response;
    if (body.expectedMtime !== undefined && body.expectedMtime !== (file?.mtime ?? null)) {
      response = json({ ok: false, error: 'File was modified since you loaded it', currentMtime: file?.mtime }, 409);
    } else {
      server.write(path, body.content);
      response = json({ ok: true, mtime: disk.get(path)!.mtime });
    }
    return await answer({ path, method }) ?? response;
  });
  const server = {
    saves, reads, fetchMock,
    text: (path: string) => disk.get(path)?.text,
    write: (path: string, text: string, mtime = ++clock) => { disk.set(path, { text, mtime }); },
    remove: (path: string) => { disk.delete(path); },
    /** Something else than the usual answer, or the usual one later. */
    answers: (next: typeof answer) => { answer = next; },
    /** Holds back the answers to these requests; what they do happens. */
    hold: (method: string, path: string) => {
      let go!: () => void;
      const wait = new Promise<void>((resolve) => { go = resolve; });
      const before = answer;
      answer = async (request) => {
        if (request.method === method && request.path === path) await wait;
        return before(request);
      };
      return go;
    },
  };
  vi.stubGlobal('fetch', fetchMock);
  return server;
}

let sequence = 0;
/** The event of the server when a file changed. */
const changed = (path: string, agentId = 'alpha', ts = Date.now()): FileTreeChangeEvent => ({ path, agentId, ts, sequence: ++sequence });

const tell = vi.fn();
const panel = (rest: Partial<PanelValue> = {}): PanelValue => ({
  tab: 'config', active: true, wide: false, compact: false, request: null, tell, lost: { since: null, trying: false, tryNow: vi.fn() }, ...rest,
});
function tab(props: Partial<React.ComponentProps<typeof ConfigTab>> = {}, value: Partial<PanelValue> = {}) {
  return (
    <PanelContext.Provider value={panel(value)}>
      <ShownContext.Provider value={value.active ?? true}><ConfigTab agentId="alpha" {...props} /></ShownContext.Provider>
    </PanelContext.Provider>
  );
}

const row = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name.replace('.', '\\.')} `) });
const openFile = async (name: string) => { await userEvent.click(await row(name)); };
const edit = async () => { await userEvent.click(await screen.findByRole('button', { name: 'Edit' })); };
const back = async (words: string) => { await userEvent.click(screen.getByRole('button', { name: words })); };
const save = async () => { await userEvent.click(screen.getByRole('button', { name: /^Save/ })); };
const editor = (name = 'SOUL.md') => openEditor(`Text of ${name}`);
const doc = async (name?: string) => (await editor(name)).state.doc.toString();
const saved = () => waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument());

function asksBeforeLeaving() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Opens SOUL.md in the editor and types. */
async function editSoul(typed: string, instead?: string) {
  const view = render(tab());
  await openFile('SOUL.md');
  await edit();
  if (typed) typeInto(await editor(), typed, instead);
  return view;
}

const SOUL = '# Soul\n\nPlain and short.\n\n## How you work\n\n- Check the data.\n';

describe('ConfigTab', () => {
  // Parts that load late are here before the first test: a busy machine needs more than a second for them
  beforeAll(async () => {
    stubTextLayout();
    Element.prototype.scrollIntoView = () => {};
    await Promise.all([loadMarkdown(), loadTextEditor()]);
  });
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetPages();
    resetTextDrafts();
    resetSkills();
    resetWorkspaceFiles();
    vi.clearAllMocks();
    atWork.agent = '';
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  describe('the index', () => {
    it('lists the files with what they are for, and counts them without waiting for the skills', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL, 'alpha/USER.md': '# User\n' });
      server.answers(({ path }) => (path === '/api/skills' ? json({ ok: true, skills: [
        { name: 'pdf', description: 'Reads PDF files', eligible: true, source: 'openclaw-bundled' },
        { name: 'speech', description: 'Reads aloud', eligible: false, source: 'openclaw-bundled', missing: { env: ['SPEECH_API_KEY'] } },
      ] }) : undefined));
      const go = server.hold('GET', '/api/skills');
      render(tab());
      expect(await screen.findByRole('heading', { name: 'Alpha runs on two files' })).toBeInTheDocument();
      expect(screen.getByText('How Alpha works and sounds')).toBeInTheDocument();
      expect(screen.getByText('Its working rules')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create HEARTBEAT.md' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Create SOUL.md' })).toBeNull();
      go();
      expect(await screen.findByRole('heading', { name: 'Alpha runs on two files and one skill' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'One not ready speech' })).toBeInTheDocument();
    });

    it('says who else has files, and shows theirs', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL, 'bravo/SOUL.md': SOUL, 'bravo/IDENTITY.md': '# Identity\n', 'bravo/TOOLS.md': '# Tools\n' });
      const { rerender } = render(tab());
      expect(await screen.findByRole('heading', { name: 'Alpha runs on one file' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Bravo' }));
      expect(await screen.findByRole('heading', { name: 'Bravo runs on three files' })).toBeInTheDocument();
      // Picked by hand it stays, also when another chat opens; with its own chat open it follows again
      rerender(tab({ agentId: 'bravo' }));
      rerender(tab({ agentId: 'alpha' }));
      expect(screen.getByRole('heading', { name: 'Bravo runs on three files' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Alpha' }));
      rerender(tab({ agentId: 'bravo' }));
      expect(await screen.findByRole('heading', { name: 'Bravo runs on three files' })).toBeInTheDocument();
    });

    it('does not take a gateway that says nothing for a workspace without files', async () => {
      const server = mockServer({});
      server.fetchMock.mockImplementation(async (input) => (String(input).startsWith('/api/workspace?')
        ? json({ ok: true, remoteWorkspace: true, files: CONFIG_FILES.map(({ key, name }) => ({ key, filename: name, exists: false })) })
        : json({ ok: true, skills: [] })));
      render(tab());
      expect(await screen.findByRole('heading', { name: "Alpha's files" })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Create/ })).toBeNull();
    });

    it('stays readable without a connection, and Create changes nothing then', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab());
      expect(await screen.findByRole('heading', { name: 'Alpha runs on one file' })).toBeInTheDocument();
      rerender(tab({}, { lost: { since: new Date().setHours(0, 4, 0, 0), trying: false, tryNow: vi.fn() } }));
      expect(screen.getByRole('alert')).toHaveTextContent('Not connected since 00:04This is how things were then.');
      await userEvent.click(screen.getByRole('button', { name: 'Create USER.md' }));
      await openFile('SOUL.md');
      expect(await screen.findByRole('heading', { name: 'Soul' })).toBeInTheDocument();
      expect(server.saves).toEqual([]);
    });

    it('asks for nothing while another tab is in view', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab({}, { active: false }));
      rerender(tab({ fileChanges: [changed('SOUL.md')] }, { active: false }));
      expect(server.fetchMock).not.toHaveBeenCalled();
      rerender(tab({}, { active: true }));
      expect(await row('SOUL.md')).toBeInTheDocument();
    });
  });

  describe('a file’s page', () => {
    it('stands with its headings in the margin, and opens the editor at the one whose Edit was pressed', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL });
      render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByRole('heading', { name: 'Soul' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'How you work' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Edit How you work' }));
      const view = await editor();
      expect(view.state.selection.main.head).toBe(SOUL.indexOf('## How you work'));
      await waitFor(() => expect(view.contentDOM).toHaveFocus());

      // And comes back to it
      fireEvent.keyDown(view.contentDOM, { key: 'Escape' });
      expect(await screen.findByRole('button', { name: 'Edit How you work' })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('heading', { name: 'Soul' })).toBeNull();
      expect(await row('SOUL.md')).toHaveFocus();
    });

    it('says whose it is beside another agent’s chat, as do its editor and the skills', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL, 'bravo/SOUL.md': SOUL }).answers(({ path }) => (path === '/api/skills'
        ? json({ ok: true, skills: [{ name: 'pdf', description: 'Reads PDF files', eligible: true, source: 'openclaw-bundled' }] })
        : undefined));
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      await screen.findByRole('heading', { name: 'Soul' });
      expect(screen.getByText('SOUL.md', { selector: '.config-file' })).toBeInTheDocument();
      rerender(tab({ agentId: 'bravo' }));
      expect(screen.getByText("Alpha's SOUL.md")).toBeInTheDocument();
      await edit();
      await editor();
      expect(screen.getByText('Alpha')).toBeInTheDocument();
      rerender(tab({ agentId: 'alpha' }));
      expect(screen.queryByText('Alpha')).toBeNull();

      await back('SOUL.md');
      await back('Config');
      await userEvent.click(await screen.findByRole('button', { name: /^One ready/ }));
      expect(await screen.findByRole('heading', { name: 'One skill is ready for Alpha' })).toBeInTheDocument();
      expect(screen.queryByText("Alpha's skills")).toBeNull();
      rerender(tab({ agentId: 'bravo' }));
      expect(screen.getByText("Alpha's skills")).toBeInTheDocument();
    });

    it('finds the heading again in text that was typed in since', async () => {
      writePersistedDraft('config-editor:soul', 'alpha', { text: SOUL.replace('Plain and short.', 'Plain.\n\nAnd short.'), base: SOUL });
      mockServer({ 'alpha/SOUL.md': SOUL });
      render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('You have unsaved changes here.')).toBeInTheDocument();
      expect(screen.getByText('Plain and short.')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Edit How you work' }));
      const view = await editor();
      const text = view.state.doc.toString();
      expect(text).toContain('And short.');
      expect(view.state.selection.main.head).toBe(text.indexOf('## How you work'));
    });

    it('shows the links of the chat in two parts, and the text when it does not read as links', async () => {
      const links = '{\n  "prefixes": ["/workspace/"],\n  "aliases": { "notes/": "/workspace/notes/" }\n}\n';
      const server = mockServer({ 'alpha/CHAT_PATH_LINKS.json': links });
      const { rerender } = render(tab());
      await openFile('CHAT_PATH_LINKS.json');
      expect(await screen.findByRole('heading', { name: 'Always linked' })).toBeInTheDocument();
      expect(screen.getByRole('term')).toHaveTextContent('notes/');
      expect(screen.getByRole('definition')).toHaveTextContent('/workspace/notes/');
      server.write('alpha/CHAT_PATH_LINKS.json', '{ "prefixes": [');
      rerender(tab({ fileChanges: [changed('CHAT_PATH_LINKS.json')] }));
      expect(await screen.findByText('{ "prefixes": [')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Always linked' })).toBeNull();
    });

    it('offers to try again when the file could not be read, and to create it only when it is known to be missing', async () => {
      const server = mockServer({});
      const answers = [json({ ok: false, error: 'Gateway timeout' }, 502), json(null, 404)];
      server.answers(({ path }) => (path === 'alpha/SOUL.md' ? answers.shift() : undefined));
      sessionStorage.setItem('nerve-panel-page:config', 'file:soul@alpha');
      render(tab());
      for (const reason of ['The gateway took too long to answer.', 'The gateway answered with an error and gave no reason.']) {
        expect(await screen.findByRole('heading', { name: 'SOUL.md did not load' })).toBeInTheDocument();
        expect(screen.getByText(reason)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /create it|^edit/i })).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      }
      expect(await screen.findByText('SOUL.md does not exist yet')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create it' })).toBeInTheDocument();
      expect(server.reads).toHaveLength(3);
    });

    it('says when the gateway does not keep such a file, and the others go on working', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL, 'alpha/TOOLS.md': '# Tools\n' });
      server.answers(({ path }) => (path === 'alpha/SOUL.md'
        ? json({ ok: false, code: 'UNSUPPORTED_FILE', error: 'This gateway does not support SOUL.md.' }, 404) : undefined));
      render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByRole('heading', { name: 'SOUL.md is not available here' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /create it|try again|^edit/i })).toBeNull();
      await back('Config');
      await openFile('TOOLS.md');
      expect(await screen.findByRole('heading', { name: 'Tools' })).toBeInTheDocument();
    });

    it('cannot be edited where the gateway takes no changes, and says so', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      server.answers(({ path }) => (path === 'alpha/SOUL.md' ? json({ ok: true, content: SOUL, mtime: 1, remoteWorkspace: true, readOnly: true }) : undefined));
      writePersistedDraft('config-editor:soul', 'alpha', { text: 'mine', base: SOUL });
      render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('This file can only be read here.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
      // What was typed before is still there to look at and to copy
      await userEvent.click(screen.getByRole('button', { name: 'Go on editing' }));
      expect(await doc()).toBe('mine');
      expect(screen.getByRole('button', { name: /^Save/ })).toHaveAttribute('aria-disabled', 'true');
    });

    it('is gone from the panel when its agent is no more, and waits until all agents are known', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL, 'charlie/SOUL.md': '# Soul of Charlie\n' });
      sessionStorage.setItem('nerve-panel-page:config', 'file:soul@charlie');
      agentList.complete = false;
      const { rerender } = render(tab());
      expect(await screen.findByRole('heading', { name: 'Soul of Charlie' })).toBeInTheDocument();
      agentList.complete = true;
      rerender(tab({ resync: 1 }));
      expect(await row('SOUL.md')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Config' })).toBeNull();
    });

    it('stands beside the index in a wide panel, and goes along to another agent', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL, 'alpha/TOOLS.md': '# Alpha’s tools\n', 'bravo/TOOLS.md': '# Bravo’s tools\n' });
      render(tab({}, { wide: true }));
      expect(await screen.findByRole('heading', { name: 'Soul' })).toBeInTheDocument();
      expect((await row('SOUL.md')).closest('li')).toHaveAttribute('data-here');
      await openFile('TOOLS.md');
      expect(await screen.findByRole('heading', { name: 'Alpha’s tools' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Bravo' }));
      expect(await screen.findByRole('heading', { name: 'Bravo’s tools' })).toBeInTheDocument();
    });
  });

  describe('creating a file', () => {
    it('writes a first heading and opens the editor below it', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      render(tab());
      await userEvent.click(await screen.findByRole('button', { name: 'Create HEARTBEAT.md' }));
      const view = await editor('HEARTBEAT.md');
      expect(server.saves).toEqual([{ path: 'alpha/HEARTBEAT.md', content: '# Heartbeat\n\n', expectedMtime: null, agentId: 'alpha' }]);
      expect(view.state.doc.toString()).toBe('# Heartbeat\n\n');
      expect(view.state.selection.main.head).toBe('# Heartbeat\n\n'.length);
      await back('HEARTBEAT.md');
      await back('Config');
      expect(await screen.findByRole('heading', { name: 'Alpha runs on two files' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Create HEARTBEAT.md' })).toBeNull();
    });

    it('starts CHAT_PATH_LINKS.json with the paths of this machine', async () => {
      Object.defineProperty(window.navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      render(tab());
      await userEvent.click(await screen.findByRole('button', { name: 'Create CHAT_PATH_LINKS.json' }));
      await editor('CHAT_PATH_LINKS.json');
      expect(server.saves).toEqual([{
        path: 'alpha/CHAT_PATH_LINKS.json',
        content: createChatPathLinksTemplate({ platform: 'linux', workspaceRoot: '/home/somebody/.openclaw/workspace' }),
        // Only while there is still no such file
        expectedMtime: null,
        agentId: 'alpha',
      }]);
    });

    it('does not put its heading over a file that was created in the meantime', async () => {
      const server = mockServer({ 'alpha/TOOLS.md': '# Tools\n' });
      render(tab());
      const create = await screen.findByRole('button', { name: 'Create SOUL.md' });
      server.write('alpha/SOUL.md', '# Soul\n\nThe agent wrote this.\n');
      await userEvent.click(create);
      expect(await screen.findByText('The agent wrote this.')).toBeInTheDocument();
      expect(tell).toHaveBeenCalledWith({ text: 'SOUL.md was created in the meantime. This is it.' });
      expect(server.text('alpha/SOUL.md')).toBe('# Soul\n\nThe agent wrote this.\n');
    });

    it('goes on when the event of its own write arrives before the answer', async () => {
      const server = mockServer({ 'alpha/TOOLS.md': '# Tools\n' });
      const { rerender } = render(tab());
      const go = server.hold('PUT', 'alpha/SOUL.md');
      await userEvent.click(await screen.findByRole('button', { name: 'Create SOUL.md' }));
      await waitFor(() => expect(server.saves).toHaveLength(1));
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      go();
      expect(await doc()).toBe('# Soul\n\n');
    });

    it('says why nothing was created', async () => {
      const server = mockServer({ 'alpha/TOOLS.md': '# Tools\n' });
      server.answers(({ method }) => (method === 'PUT' ? json({ ok: false, error: 'Failed to write file' }, 500) : undefined));
      render(tab());
      await userEvent.click(await screen.findByRole('button', { name: 'Create SOUL.md' }));
      await waitFor(() => expect(tell).toHaveBeenCalledWith({ text: 'SOUL.md was not created. Failed to write file.' }));
    });
  });

  describe('unsaved text', () => {
    it('has the text of the file to the letter, and copies it with its marks', async () => {
      const text = '# Agreement\n\n## Handoff\n    1. Test   the **preview**.\t\n';
      mockServer({ 'alpha/SOUL.md': text });
      await editSoul('');
      const view = await editor();
      expect(view.state.doc.toString()).toBe(text);
      act(() => { view.dispatch({ selection: { anchor: 0, head: text.length } }); });
      expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(text);
    });

    it('waits, even when it is empty, while its file is still being read', async () => {
      writePersistedDraft('config-editor:soul', 'alpha', '');
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      server.hold('GET', 'alpha/SOUL.md');
      sessionStorage.setItem('nerve-panel-page:config', 'edit:soul@alpha');
      render(tab());
      expect(await doc()).toBe('');
      expect(screen.getByRole('button', { name: /^Save/ })).toHaveAttribute('aria-disabled', 'true');
      expect(readPersistedDraft('config-editor:soul', 'alpha')).toBe('');
    });

    it('survives in three files, over other files, agents, tabs, chats and a reload, and nobody asks', async () => {
      const files = { 'alpha/SOUL.md': SOUL, 'alpha/TOOLS.md': '# Tools\n', 'bravo/USER.md': '# User\n' };
      mockServer(files);
      const { rerender, unmount } = render(tab());
      for (const [name, typed] of [['SOUL.md', 'One.'], ['TOOLS.md', 'Two.']]) {
        await openFile(name);
        await edit();
        typeInto(await editor(name), typed);
        // Another tab and back, with the page as it was
        rerender(tab({}, { active: false }));
        rerender(tab({}, { active: true }));
        await back(name);
        await back('Config');
      }
      await userEvent.click(screen.getByRole('button', { name: 'Bravo' }));
      await openFile('USER.md');
      await edit();
      typeInto(await editor('USER.md'), 'Three.');
      await back('USER.md');
      await back('Config');
      rerender(tab({ agentId: 'bravo' }));
      expect(screen.getAllByText('Unsaved changes')).toHaveLength(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(asksBeforeLeaving()).toBe(true);

      unmount();
      resetPages();
      resetTextDrafts();
      mockServer(files);
      const again = render(tab());
      expect(await screen.findAllByText('Unsaved changes')).toHaveLength(2);
      await openFile('SOUL.md');
      await userEvent.click(await screen.findByRole('button', { name: 'Go on editing' }));
      expect(await doc()).toBe(`${SOUL}One.`);
      await back('SOUL.md');
      await back('Config');
      await openFile('TOOLS.md');
      await userEvent.click(await screen.findByRole('button', { name: 'Go on editing' }));
      expect(await doc('TOOLS.md')).toBe('# Tools\nTwo.');
      await back('TOOLS.md');
      await back('Config');
      again.rerender(tab({ agentId: 'bravo' }));
      await openFile('USER.md');
      await userEvent.click(await screen.findByRole('button', { name: 'Go on editing' }));
      expect(await doc('USER.md')).toBe('# User\nThree.');
    });

    it('stays where it is typed when another chat opens', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL, 'bravo/SOUL.md': '# Soul of Bravo\n' });
      const { rerender } = await editSoul('Mine.');
      rerender(tab({ agentId: 'bravo' }));
      expect(await doc()).toBe(`${SOUL}Mine.`);
      // Now it says whose it is, since the chat beside it is somebody else's
      expect(screen.getByText('Alpha')).toBeInTheDocument();
      await back('SOUL.md');
      await back('Config');
      expect(await screen.findByRole('heading', { name: 'Bravo runs on one file' })).toBeInTheDocument();
    });

    it('asks before the page is left only while the text differs from the file', async () => {
      mockServer({ 'alpha/SOUL.md': SOUL });
      await editSoul('');
      expect(asksBeforeLeaving()).toBe(false);
      typeInto(await editor(), 'x');
      expect(asksBeforeLeaving()).toBe(true);
      typeInto(await editor(), '', 'x');
      expect(asksBeforeLeaving()).toBe(false);
      typeInto(await editor(), 'Mine.');
      expect(asksBeforeLeaving()).toBe(true);
      await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(asksBeforeLeaving()).toBe(false);
      expect(await doc()).toBe(SOUL);
      expect(readPersistedDraft('config-editor:soul', 'alpha')).toBeNull();
    });
  });

  describe('a file that changed underneath', () => {
    const theirs = SOUL.replace('Plain and short.', 'Plain, short and warm.');
    const notice = () => screen.findByRole('alert');

    it('keeps both changes when they touch different lines, and nothing else differs', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('- Say what you are unsure about.\n');
      server.write('alpha/SOUL.md', theirs, new Date(2026, 10, 23, 10, 24).getTime());
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));

      const box = await notice();
      expect(box).toHaveTextContent(/^This file changed .*10:24, after you opened it\. It touched other lines than you did:/);
      expect(box).toHaveTextContent('Plain, short and warm.');
      expect(await doc()).toBe(`${SOUL}- Say what you are unsure about.\n`);
      expect(server.saves).toEqual([]);

      await userEvent.click(within(box).getByRole('button', { name: 'Keep both' }));
      expect(screen.getByText('1 line').parentElement).toHaveTextContent('1 line changed');
      expect(server.saves).toEqual([]);
      await save();
      await saved();
      expect(server.text('alpha/SOUL.md')).toBe(`${theirs}- Say what you are unsure about.\n`);
    });

    it('loses nothing when both changed the same line, until somebody chose', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('Plain and kind.', 'Plain and short.');
      server.write('alpha/SOUL.md', theirs);
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      const box = await notice();
      expect(box).toHaveTextContent('It touched a line you changed as well:');
      expect(within(box).queryByRole('button', { name: 'Keep both' })).toBeNull();
      await save();
      fireEvent.keyDown((await editor()).contentDOM, { key: 's', ctrlKey: true });
      expect(server.saves).toEqual([]);
      expect(server.text('alpha/SOUL.md')).toBe(theirs);

      await userEvent.click(within(box).getByRole('button', { name: 'Take the new version' }));
      expect(await doc()).toBe(theirs);
      act(() => tell.mock.calls.at(-1)![0].undo());
      expect(await doc()).toBe(SOUL.replace('Plain and short.', 'Plain and kind.'));
      expect(await notice()).toBeInTheDocument();
    });

    it('names the agent only while it works', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('Mine.');
      atWork.agent = 'alpha';
      server.write('alpha/SOUL.md', theirs);
      const event = changed('SOUL.md');
      rerender(tab({ fileChanges: [event] }));
      expect(await notice()).toHaveTextContent(/^Alpha changed this file/);
      expect(screen.getByRole('button', { name: "Take Alpha's version" })).toBeInTheDocument();
      // It says so of that change also when the agent is done
      atWork.agent = '';
      rerender(tab({ fileChanges: [event] }));
      expect(await notice()).toHaveTextContent(/^Alpha changed this file/);
    });

    it('meets the newer version at the save when nobody told it before', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      await editSoul('Mine.');
      server.write('alpha/SOUL.md', theirs);
      await save();
      expect(await notice()).toHaveTextContent(/^This file changed/);
      expect(server.saves).toHaveLength(1);
      expect(server.text('alpha/SOUL.md')).toBe(theirs);
      expect(await doc()).toBe(`${SOUL}Mine.`);
      expect(screen.queryByText('Saved')).toBeNull();
    });

    it('saves over the version it told about after Keep mine, and over no later one', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      await editSoul('Plain and kind.', 'Plain and short.');
      server.write('alpha/SOUL.md', theirs);
      await save();
      await userEvent.click(within(await notice()).getByRole('button', { name: 'Keep mine' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(server.text('alpha/SOUL.md')).toBe(theirs);

      server.write('alpha/SOUL.md', SOUL.replace('Plain and short.', 'Short.'));
      await save();
      expect(await notice()).toHaveTextContent('Short.');
      expect(server.text('alpha/SOUL.md')).toBe(SOUL.replace('Plain and short.', 'Short.'));
      await userEvent.click(within(await notice()).getByRole('button', { name: 'Keep mine' }));
      await save();
      await saved();
      expect(server.text('alpha/SOUL.md')).toBe(SOUL.replace('Plain and short.', 'Plain and kind.'));
    });

    it('says nothing when only the version is new, and saves over that', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      await editSoul('Mine.');
      server.write('alpha/SOUL.md', SOUL);
      await save();
      await saved();
      expect(server.text('alpha/SOUL.md')).toBe(`${SOUL}Mine.`);
      expect(server.saves).toHaveLength(2);
    });

    it('takes no notice of its own save when that comes back as an event', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('Mine.');
      await save();
      await saved();
      typeInto(await editor(), ' And more.');
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      await waitFor(() => expect(server.reads.length).toBeGreaterThan(1));
      await act(async () => {});
      expect(screen.queryByRole('alert')).toBeNull();
      expect(await doc()).toBe(`${SOUL}Mine. And more.`);
    });

    it('takes the new text into an editor in which nothing was typed', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('');
      server.write('alpha/SOUL.md', theirs);
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      await waitFor(async () => expect(await doc()).toBe(theirs));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('says that the file was deleted, and brings it back only with Keep mine and Save', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('Mine.');
      server.remove('alpha/SOUL.md');
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      const box = await notice();
      expect(box).toHaveTextContent(/^This file was deleted .*, after you opened it\. Your text is only here now\./);
      await userEvent.click(within(box).getByRole('button', { name: 'Keep mine' }));
      expect(server.text('alpha/SOUL.md')).toBeUndefined();
      await save();
      await waitFor(() => expect(server.text('alpha/SOUL.md')).toBe(`${SOUL}Mine.`));
      expect(server.saves).toEqual([expect.objectContaining({ expectedMtime: null })]);
    });

    it('leads to the page that says so when a deleted file was only open', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = await editSoul('');
      server.remove('alpha/SOUL.md');
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      expect(await screen.findByText('SOUL.md does not exist yet')).toBeInTheDocument();
    });

    it.each<[string, unknown, RegExp]>([
      ['a draft from days ago', { text: 'mine', base: SOUL }, /^This file changed/],
      ['a draft from a Nerve that did not store what it was made from', 'mine', /^This file may have changed since you wrote this\./],
    ])('does not let %s undo what was written since', async (_kind, draft, words) => {
      writePersistedDraft('config-editor:soul', 'alpha', draft);
      const server = mockServer({ 'alpha/SOUL.md': theirs });
      sessionStorage.setItem('nerve-panel-page:config', 'edit:soul@alpha');
      render(tab());
      expect(await notice()).toHaveTextContent(words);
      expect(await doc()).toBe('mine');
      await save();
      expect(server.saves).toEqual([]);
    });

    it('goes on with a draft whose file is as it was', async () => {
      writePersistedDraft('config-editor:soul', 'alpha', { text: `${SOUL}Mine.`, base: SOUL });
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      sessionStorage.setItem('nerve-panel-page:config', 'edit:soul@alpha');
      render(tab());
      await waitFor(() => expect(screen.getByRole('button', { name: /^Save/ })).not.toHaveAttribute('aria-disabled'));
      expect(screen.queryByRole('alert')).toBeNull();
      await save();
      await saved();
      expect(server.text('alpha/SOUL.md')).toBe(`${SOUL}Mine.`);
    });
  });

  describe('a save', () => {
    it('does not come back as an unsaved edit when the page was left before the answer', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { unmount } = await editSoul('Mine.');
      const go = server.hold('PUT', 'alpha/SOUL.md');
      await save();
      unmount();
      go();
      await waitFor(() => expect(readPersistedDraft('config-editor:soul', 'alpha')).toBeNull());
    });

    it('that was refused keeps the text, and the page has no Edit from then on', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      server.answers(({ method }) => (method === 'PUT' ? json({ ok: false, error: 'Not available', code: 'gateway_unsupported' }, 501) : undefined));
      await editSoul('Mine.');
      await save();
      expect(await screen.findByText('The gateway you are connected to takes no changes to SOUL.md. Your text is kept here.')).toBeInTheDocument();
      expect(await doc()).toBe(`${SOUL}Mine.`);
      await back('SOUL.md');
      expect(await screen.findByText('This file can only be read here.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
      expect(readPersistedDraft('config-editor:soul', 'alpha')).toEqual({ text: `${SOUL}Mine.`, base: SOUL });
    });

    it('that failed says why and what is left, and can be tried again', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const refusals = [json({ ok: false, error: 'Content too large (max 100KB)' }, 400)];
      server.answers(({ method }) => (method === 'PUT' ? refusals.shift() : undefined));
      await editSoul('Mine.');
      server.write('alpha/SOUL.md', SOUL);
      await save();
      expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. Content too large (max 100KB). Your text is still here.');
      await save();
      await saved();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('when a file changes on disk', () => {
    const theirs = SOUL.replace('Plain and short.', 'Plain, short and warm.');
    const soulReads = (server: ReturnType<typeof mockServer>) => server.reads.filter((path) => path === 'alpha/SOUL.md').length;

    it.each([
      ['on its own', () => [changed('SOUL.md')]],
      ['together with another one', () => [changed('SOUL.md'), changed('notes/today.md')]],
    ])('shows the new text, %s', async (_, events) => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      server.write('alpha/SOUL.md', theirs);
      rerender(tab({ fileChanges: events() }));
      expect(await screen.findByText('Plain, short and warm.')).toBeInTheDocument();
    });

    it('goes by the file and the agent of the page, whoever has the chat', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL, 'bravo/SOUL.md': '# Soul\n\nBravo.\n' });
      const events: FileTreeChangeEvent[] = [];
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      for (const event of [changed('IDENTITY.md'), changed('SOUL.md', 'bravo'), changed('notes/SOUL.md')]) {
        events.push(event);
        rerender(tab({ fileChanges: [...events] }));
      }
      await act(async () => {});
      expect(soulReads(server)).toBe(1);

      await back('Config');
      await userEvent.click(screen.getByRole('button', { name: 'Bravo' }));
      await openFile('SOUL.md');
      expect(await screen.findByText('Bravo.')).toBeInTheDocument();
      server.write('bravo/SOUL.md', '# Soul\n\nBravo, and more.\n');
      events.push(changed('SOUL.md', 'bravo'));
      rerender(tab({ fileChanges: [...events] }));
      expect(await screen.findByText('Bravo, and more.')).toBeInTheDocument();
    });

    it('does not read again for an event it already had', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      sessionStorage.setItem('nerve-panel-page:config', 'file:soul@alpha');
      render(tab({ fileChanges: [changed('SOUL.md')] }));
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      expect(soulReads(server)).toBe(1);
    });

    it('reads once more when a change arrives while a read is on its way', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const go = server.hold('GET', 'alpha/SOUL.md');
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      await waitFor(() => expect(soulReads(server)).toBe(1));
      const first = changed('SOUL.md');
      rerender(tab({ fileChanges: [first] }));
      // A later one of another file does not make it forget
      rerender(tab({ fileChanges: [first, changed('IDENTITY.md')] }));
      server.write('alpha/SOUL.md', theirs);
      go();
      expect(await screen.findByText('Plain, short and warm.')).toBeInTheDocument();
      expect(soulReads(server)).toBe(2);
    });

    it('reads what it missed while another tab was in view, or while the events did not come', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      rerender(tab({}, { active: false }));
      server.write('alpha/SOUL.md', theirs);
      const events = [changed('SOUL.md')];
      rerender(tab({ fileChanges: events }, { active: false }));
      expect(soulReads(server)).toBe(1);
      rerender(tab({ fileChanges: events }));
      expect(await screen.findByText('Plain, short and warm.')).toBeInTheDocument();
      server.write('alpha/SOUL.md', SOUL);
      rerender(tab({ fileChanges: events, resync: 1 }));
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
    });

    it('edits the new text when Edit is pressed while that is on its way', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      server.write('alpha/SOUL.md', theirs);
      const go = server.hold('GET', 'alpha/SOUL.md');
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      await edit();
      expect(await doc()).toBe(SOUL);
      go();
      await waitFor(async () => expect(await doc()).toBe(theirs));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps Edit off after a read that failed, until one works', async () => {
      const server = mockServer({ 'alpha/SOUL.md': SOUL });
      const { rerender } = render(tab());
      await openFile('SOUL.md');
      expect(await screen.findByText('Plain and short.')).toBeInTheDocument();
      server.write('alpha/SOUL.md', theirs);
      const failures = [json({ ok: false, error: 'Could not read the workspace file. Try again.' }, 500)];
      server.answers(({ path }) => (path === 'alpha/SOUL.md' ? failures.shift() : undefined));
      rerender(tab({ fileChanges: [changed('SOUL.md')] }));
      expect(await screen.findByText(/Could not refresh\. Could not read the workspace file\./)).toBeInTheDocument();
      expect(screen.getByText('Plain and short.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('Plain, short and warm.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit' })).not.toHaveAttribute('aria-disabled');
    });
  });
});
