import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendItem, replaceRange } from '../../../server/lib/memory-text';
import { openEditor, stubTextLayout, typeInto } from '@/features/workspace/editor/editorTesting';
import { resetTextDrafts } from '@/features/workspace/editor';
import { loadTextEditor } from '@/features/workspace/editor/loadTextEditor';
import { PanelContext, type PanelValue } from '@/features/workspace/panel/panelContext';
import { resetPages } from '@/features/workspace/panel/panelPages';
import type { ToastMessage } from '@/hooks/useToast';
import { publishGatewayAnnouncesCapabilities, publishGatewayMethods, forgetGatewayRouteAnswers } from '@/lib/gatewayMethods';
import { resetNotes } from './agentNotes';
import { loadNotesMarkdown } from './loadNotesMarkdown';
import { newMemories, openLines } from './memoryDrafts';
import { handleMemoryEvent } from './memoryEvents';
import { MemoryTab } from './MemoryTab';

vi.mock('@/features/sessions/useAgents', () => {
  const agents = [{ id: 'ada', name: 'Ada', letters: 'A' }, { id: 'bo', name: 'Bo', letters: 'B' }];
  return { useAgents: () => agents, useAgentsKnown: () => true };
});

const NOW = new Date(2026, 10, 23, 10, 26);
const MEMORY = [
  '# MEMORY.md', '', '## Team', '- Planning is Monday', '- Bo owns the **release** checks', '  - and signs them', '- See [the plan](https://example.com/plan)', '',
  '## Prices', '| Plan | Price |', '|---|---|', '| Small | 9 |', '', '- Prices hold until May', '', '## Team', '- Planning is Monday', '',
].join('\n');

type Files = Record<string, string>;
interface Sent { method: string; path: string; body: Record<string, unknown> }

/** An agent's files, and the routes on them. */
let disk: Record<string, Files>;
let sent: Sent[];
let reads: string[];
let fail: ((sent: Sent) => Response | Promise<Response> | null) | null;
let remote: boolean;
let toasts: ToastMessage[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const nameOf = (file: unknown) => (file === null ? 'MEMORY.md' : `memory/${String(file)}.md`);

async function route(url: string, init?: RequestInit): Promise<Response> {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
  const request = { method: init?.method ?? 'GET', path: pathname, body };
  if (init?.method) sent.push(request);
  else reads.push(url);
  const failed = await fail?.(request);
  if (failed) return failed;
  const files = disk[String(body.agentId ?? searchParams.get('agentId'))];
  if (request.method === 'GET') {
    const from = searchParams.get('from') ?? '';
    const all = Object.keys(files).filter((name) => name.startsWith('memory/')).map((name) => name.slice(7, -3)).sort().reverse();
    const dated = all.filter((name) => /^\d{4}/.test(name));
    const wanted = dated.filter((name) => name.slice(0, 10) >= from);
    const days = [...wanted, ...all.filter((name) => !dated.includes(name))];
    return json({
      ok: true, memory: files['MEMORY.md'] ?? null, older: wanted.length < dated.length, daily: remote ? 'unavailable' : 'ok',
      days: remote ? [] : days.map((file) => ({ date: dated.includes(file) ? file.slice(0, 10) : null, file, content: files[nameOf(file)] })),
    });
  }
  if (request.method === 'POST') {
    files['MEMORY.md'] = appendItem(files['MEMORY.md'] ?? '# MEMORY.md\n', String(body.text), String(body.section));
    return json({ ok: true, result: { written: true } });
  }
  const name = nameOf(body.file);
  if (files[name] === undefined) return json({ ok: false, error: 'File not found' }, 404);
  const changed = replaceRange(files[name], body as unknown as Parameters<typeof replaceRange>[1]);
  if (!changed.ok) return json({ ok: false, error: changed.error }, changed.status);
  files[name] = changed.text;
  return json({ ok: true, file: body.file, content: changed.text });
}

const LINKED = { since: null, trying: false, tryNow: () => {} };
const tell = (toast: ToastMessage) => { toasts.push(toast); };

function Panel({ agentId = 'ada', ...panel }: Partial<PanelValue> & { agentId?: string }) {
  return (
    <PanelContext.Provider value={{ tab: 'memory', active: true, wide: false, compact: false, lost: LINKED, tell, request: null, ...panel }}>
      <MemoryTab agentId={agentId} />
    </PanelContext.Provider>
  );
}

async function open(panel: Parameters<typeof Panel>[0] = {}) {
  const view = render(<Panel {...panel} />);
  await screen.findByRole('heading', { level: 2, name: /noted|remember|mention/ });
  return view;
}

const part = (name: string, skip = 0) => within(screen.getAllByRole('region', { name })[skip]);
/** jsdom leaves out the space between two pieces of a name, which browsers read. */
const line = (words: string) => screen.getAllByRole('button', { name: (name) => name.replace(/^Edit: ?/, '') === words && name.startsWith('Edit:') })[0];
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^A line under/ });
const file = (name = 'MEMORY.md', agent = 'ada') => disk[agent][name];

// Parts that load late are here before the first test: a busy machine needs more than a second for them
beforeAll(async () => {
  stubTextLayout();
  await Promise.all([loadNotesMarkdown(), loadTextEditor()]);
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  localStorage.clear();
  sessionStorage.clear();
  resetPages();
  resetNotes();
  resetTextDrafts();
  openLines.reset();
  newMemories.reset();
  disk = {
    ada: {
      'MEMORY.md': MEMORY,
      'memory/2026-11-23.md': '# 2026-11-23\n\n- Retry test fixed\n- Launch week closed\n',
      'memory/2026-11-20.md': '# 2026-11-20\n\n- Retro draft started\n',
      'memory/2026-10-28.md': '- A quiet launch rehearsal\n',
    },
    bo: { 'MEMORY.md': '## Checks\n- Tests pass three times\n' },
  };
  sent = [];
  reads = [];
  fail = null;
  remote = false;
  toasts = [];
  vi.stubGlobal('fetch', vi.fn(route));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => {
    publishGatewayMethods(null);
    publishGatewayAnnouncesCapabilities(false);
    forgetGatewayRouteAnswers();
  });
});

describe('the page', () => {
  it('shows today’s notes and every section in the order of the file', async () => {
    await open();
    expect(screen.getByRole('heading', { name: 'Ada noted two things today' })).toBeInTheDocument();
    expect(screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))).toEqual(['Monday 23 November', 'Team', 'Prices', 'Team']);
    expect(part('Monday 23 November').getByText('Today')).toBeInTheDocument();
    expect(await screen.findByText('release')).toHaveProperty('tagName', 'STRONG');
    // Three lines, one of them with another one under it
    expect(part('Team').getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('link', { name: 'the plan' })).toHaveAttribute('href', 'https://example.com/plan');
    expect(screen.getByRole('columnheader', { name: 'Plan' })).toBeInTheDocument();
  });

  it('lights the days that have notes on the strip, and steps from one to the next', async () => {
    const user = userEvent.setup();
    await open();
    const strip = within(screen.getByRole('group', { name: 'Days with notes' }));
    expect(strip.getAllByRole('button').map((day) => day.getAttribute('aria-label'))).toEqual(['Wednesday 28 October, 1 line', 'Friday 20 November, 1 line', 'Monday 23 November, 2 lines']);
    expect(strip.getByRole('button', { pressed: true })).toHaveAccessibleName('Monday 23 November, 2 lines');
    expect(screen.getByRole('button', { name: 'The next day with notes' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'The day before with notes' }));
    expect(await screen.findByText('Retro draft started')).toBeInTheDocument();
    expect(screen.queryByText('Retry test fixed')).toBeNull();
    expect(screen.getByRole('button', { name: 'The day before with notes' })).toHaveFocus();
    await user.click(strip.getByRole('button', { name: /28 October/ }));
    expect(await screen.findByText('A quiet launch rehearsal')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'The day before with notes' })).toBeDisabled();
  });

  it('reaches notes older than the strip, which moves back with them', async () => {
    const user = userEvent.setup();
    disk.ada['memory/2026-06-02.md'] = '- Long ago\n';
    await open();
    await user.click(screen.getByRole('button', { name: /28 October/ }));
    await user.click(screen.getByRole('button', { name: 'The day before with notes' }));
    expect(await screen.findByText('Long ago')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tuesday 2 June, 1 line' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'The day before with notes' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'The next day with notes' }));
    expect(await screen.findByText('A quiet launch rehearsal')).toBeInTheDocument();
  });

  it('shows each file of a day, the titles of its entries, and files without a date after the days', async () => {
    disk.ada['memory/2026-11-23-standup.md'] = '## Blockers\n- None\n\n## Later\n- Lunch\n';
    disk.ada['memory/people.md'] = '# People\n- Reads on a phone\n';
    await open();
    const standup = part('Monday 23 November, standup');
    expect(standup.getAllByRole('heading').map((heading) => heading.textContent)).toEqual(['Blockers', 'Later']);
    expect(part('Other notes').getByText('Reads on a phone')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Monday 23 November, 4 lines' })).toBeInTheDocument();
  });

  it('lists every day beside the sections in a wide panel', async () => {
    await open({ wide: true });
    expect(screen.getByRole('heading', { name: 'Daily notes' })).toBeInTheDocument();
    expect(screen.getByText('Retry test fixed')).toBeInTheDocument();
    expect(screen.getByText('A quiet launch rehearsal')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'The day before with notes' })).toBeNull();
  });
});

describe('changing a line', () => {
  it('saves with Enter, changes that line of the file only, and lights it', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue('Planning is Monday');
    expect(box().selectionStart).toBe('Planning is Monday'.length);
    await user.keyboard(' at 09:00{Enter}');
    await waitFor(() => expect(line('Planning is Monday at 09:00')).toHaveFocus());
    expect(file()).toBe(MEMORY.replace('Planning is Monday', 'Planning is Monday at 09:00'));
    expect(line('Planning is Monday at 09:00').closest('li')).toHaveAttribute('data-fresh');
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(['PUT /api/memories/text']);
    expect(localStorage.getItem('nerve:workspace:ada:draft:memory-line')).toBeNull();
  });

  it('shows the raw Markdown, and keeps what is indented under the line', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Bo owns the **release** checks'));
    expect(box()).toHaveValue('Bo owns the **release** checks');
    expect(screen.getByText('and signs them')).toBeInTheDocument();
    await user.clear(box());
    await user.type(box(), 'Ada does');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(file()).toBe(MEMORY.replace('Bo owns the **release** checks', 'Ada does')));
  });

  it('closes with Escape, sends nothing, and keeps the key to itself', async () => {
    const user = userEvent.setup();
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    await open();
    await user.click(line('Planning is Monday'));
    await user.keyboard(' or not');
    outside.mockClear();
    await user.keyboard('{Escape}');
    expect(outside).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outside);
    expect(line('Planning is Monday')).toHaveFocus();
    expect(sent).toHaveLength(0);
    expect(file()).toBe(MEMORY);
  });

  it('leaves Enter to an input method that is composing', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(box(), { key: 'Escape', keyCode: 229 });
    expect(box()).toBeInTheDocument();
  });

  it('saves the open line before it opens another one', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    await user.keyboard('!');
    await user.click(line('Prices hold until May'));
    await waitFor(() => expect(box()).toHaveValue('Prices hold until May'));
    expect(file()).toBe(MEMORY.replace('Planning is Monday', 'Planning is Monday!'));
  });

  it('stays with the open line when that cannot be saved, and says why', async () => {
    const user = userEvent.setup();
    await open();
    fail = ({ method }) => (method === 'PUT' ? json({ ok: false, error: 'The disk is full.' }, 500) : null);
    await user.click(line('Planning is Monday'));
    await user.keyboard('!');
    await user.click(line('Prices hold until May'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. The disk is full. Your text is still here.');
    expect(box()).toHaveValue('Planning is Monday!');
    fail = null;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(file()).toContain('Planning is Monday!'));
  });

  it('forgets a line, also when no text is left, and brings every byte back with Undo', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    await user.click(screen.getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(toasts.map(({ text }) => text)).toEqual(['Forgotten.']));
    expect(file()).toBe(MEMORY.replace('- Planning is Monday\n', ''));
    await act(async () => toasts[0].undo?.());
    await waitFor(() => expect(file()).toBe(MEMORY));
    await waitFor(() => expect(line('Planning is Monday')).toHaveFocus());

    await user.click(line('Retry test fixed'));
    await user.clear(box());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(file('memory/2026-11-23.md')).toBe('# 2026-11-23\n\n- Launch week closed\n'));
    expect(line('Launch week closed')).toHaveFocus();
  });

  it('keeps the box when the line changed underneath, says what it reads now, and saves over that next time', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Prices hold until May'));
    await user.keyboard(' or June');
    disk.ada['MEMORY.md'] = MEMORY.replace('Prices hold until May', 'Prices hold until July');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('This line changed while you were editing. It now reads “Prices hold until July”.');
    expect(box()).toHaveValue('Prices hold until May or June');
    expect(file()).toContain('July');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(file()).toBe(MEMORY.replace('until May', 'until May or June')));
  });

  it('offers to add the words again when the line is gone', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Prices hold until May'));
    await user.keyboard('!');
    disk.ada['MEMORY.md'] = MEMORY.replace('- Prices hold until May\n', '');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('This line changed while you were editing. It is not there any more.');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(file()).toContain('| Small | 9 |\n- Prices hold until May!\n'));
  });

  it('keeps the cursor in the box while somebody types and the line is taken away', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    await user.keyboard(' at');
    const before = box();
    disk.ada['MEMORY.md'] = MEMORY.replace('- Planning is Monday\n', '');
    act(() => handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'ada' }, ts: 1 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Forget' })).toBeNull());
    expect(box()).toBe(before);
    expect(box()).toHaveFocus();
    await user.keyboard(' nine');
    expect(box()).toHaveValue('Planning is Monday at nine');
  });

  it('keeps what was typed when the whole section is gone, in the form at the top', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Prices hold until May'));
    await user.keyboard('!');
    disk.ada['MEMORY.md'] = '## Team\n- Planning is Monday\n';
    await user.keyboard('{Enter}');
    const text = await screen.findByRole('textbox', { name: 'What should Ada remember?' });
    expect(text).toHaveValue('Prices hold until May!');
    expect(text).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Name of the new section' })).toHaveValue('Prices');
    expect(screen.getByRole('alert')).toHaveTextContent('This line changed while you were editing. Its section is not there any more. Your text is still here.');
  });

  it('leaves an open line alone when an agent changes the file, and carries the change over', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(line('Planning is Monday'));
    await user.keyboard(' at 09:00');
    disk.ada['MEMORY.md'] = MEMORY.replace('## Team\n', '## Team\n- Cem is new\n');
    act(() => handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'ada' }, ts: 1 }));
    expect(await screen.findByText('Cem is new')).toBeInTheDocument();
    expect(box()).toHaveValue('Planning is Monday at 09:00');
    expect(box()).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(file()).toBe(MEMORY.replace('## Team\n- Planning is Monday', '## Team\n- Cem is new\n- Planning is Monday at 09:00')));
  });

  it('has a half changed line again after a reload, and after a look at another agent', async () => {
    const user = userEvent.setup();
    const view = await open();
    await user.click(line('Planning is Monday'));
    await user.keyboard(' at');
    await user.click(screen.getByRole('button', { name: 'Bo' }));
    expect(await screen.findByText('Tests pass three times')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /^A line/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ada' }));
    expect(box()).toHaveValue('Planning is Monday at');
    view.unmount();
    openLines.reset();
    resetNotes();
    await open();
    expect(box()).toHaveValue('Planning is Monday at');
    // Nobody opened it now, so the focus stays with whatever has it
    expect(box()).not.toHaveFocus();
    expect(sent).toHaveLength(0);
  });
});

describe('adding', () => {
  it('adds a line at the end of a section, and to the agent’s own search', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Prices').getByRole('button', { name: 'Add a line' }));
    expect(screen.queryByRole('button', { name: 'Forget' })).toBeNull();
    await user.keyboard('One more{Enter}');
    await waitFor(() => expect(file()).toBe(MEMORY.replace('until May\n', 'until May\n- One more\n')));
    expect(sent.map(({ method }) => method)).toEqual(['POST']);
    await waitFor(() => expect(line('One more').closest('li')).toHaveAttribute('data-fresh'));
  });

  it('gives the focus back to Add a line when nothing is added', async () => {
    const user = userEvent.setup();
    await open();
    const add = () => part('Prices').getByRole('button', { name: 'Add a line' });
    add().focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'A line under Prices' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(add()).toHaveFocus());
  });

  it('adds a line to the day that is open, and to the second of two sections of one name', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Monday 23 November').getByRole('button', { name: 'Add a line' }));
    await user.keyboard('Lunch{Enter}');
    await waitFor(() => expect(file('memory/2026-11-23.md')).toBe('# 2026-11-23\n\n- Retry test fixed\n- Launch week closed\n- Lunch\n'));
    await user.click(part('Team', 1).getByRole('button', { name: 'Add a line' }));
    await user.keyboard('The second{Enter}');
    await waitFor(() => expect(file()).toBe(`${MEMORY}- The second\n`));
  });

  it('takes the text first, then the section it goes under', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    const text = screen.getByRole('textbox', { name: 'What should Ada remember?' });
    expect(text).toHaveFocus();
    const under = within(screen.getByRole('group', { name: 'Section' }));
    expect(under.getAllByRole('button').map((chip) => chip.textContent)).toEqual(['Team', 'Prices', 'Team (2)', 'New section']);
    expect(under.getByRole('button', { pressed: true })).toHaveTextContent('Team');
    await user.keyboard('The retro is on Friday');
    await user.click(under.getByRole('button', { name: 'Prices' }));
    await user.click(screen.getByRole('button', { name: 'Remember this' }));
    await waitFor(() => expect(file()).toContain('- Prices hold until May\n- The retro is on Friday\n'));
    expect(sent[0]).toEqual({ method: 'POST', path: '/api/memories', body: { agentId: 'ada', section: 'Prices', text: 'The retro is on Friday' } });
    expect(screen.queryByRole('textbox', { name: 'What should Ada remember?' })).toBeNull();
  });

  it('makes a new section, and asks for what is missing', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.click(screen.getByRole('button', { name: 'Remember this' }));
    expect(screen.getByRole('alert')).toHaveTextContent('There is nothing to remember yet.');
    await user.type(screen.getByRole('textbox', { name: 'What should Ada remember?' }), 'Cem starts in May');
    await user.click(screen.getByRole('button', { name: 'New section' }));
    await user.click(screen.getByRole('button', { name: 'Remember this' }));
    expect(screen.getByRole('alert')).toHaveTextContent('The new section needs a name.');
    expect(sent).toHaveLength(0);
    await user.type(screen.getByRole('textbox', { name: 'Name of the new section' }), 'People{Enter}');
    await waitFor(() => expect(file()).toBe(`${MEMORY}\n## People\n- Cem starts in May\n`));
  });

  it('keeps the memory and its section when it cannot be stored, and sends the same again', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.keyboard('Keep this');
    fail = ({ method }) => (method === 'POST' ? json({ ok: false, error: 'Failed to store memory' }, 500) : null);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. Failed to store memory. Your text is still here.');
    fail = null;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual(sent[0]);
  });

  it('puts the form away for another line and has its text again after that', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.keyboard('Half a thought');
    await user.click(line('Prices hold until May'));
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('textbox', { name: 'What should Ada remember?' })).toHaveValue('Half a thought');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus();
  });
});

describe('searching', () => {
  const find = async (words: string) => {
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Search what Ada remembers' }), words);
    return user;
  };

  it('keeps the lines that match, marks the words, and lights a day of four weeks ago', async () => {
    await open();
    await find('launch');
    expect(screen.getByRole('heading', { name: '2 lines mention launch' })).toBeInTheDocument();
    expect(screen.getAllByText(/^launch$/i).map((hit) => hit.tagName)).toEqual(['MARK', 'MARK']);
    expect(screen.queryByText('Retry test fixed')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Team' })).toBeNull();
    const strip = within(screen.getByRole('group', { name: 'Days with notes' }));
    expect(strip.getAllByRole('button').filter((day) => day.dataset.state === 'lit').map((day) => day.title)).toEqual(['Wednesday 28 October, 1 line', 'Monday 23 November, 2 lines']);
    expect(strip.getByRole('button', { name: /20 November/ }).dataset.state).toBe('dim');
    expect(screen.queryByRole('button', { name: 'Add a line' })).toBeNull();
  });

  it('finds words in bold, in links and under a line, whatever their accents, and empties with Escape', async () => {
    disk.ada['MEMORY.md'] = '## Travel\n- **İstanbul** in [Çeşme](https://example.com)\n- Bags\n  - the grüne one\n';
    await open();
    const user = await find('istanbul cesme');
    expect(await screen.findByText('İstanbul')).toHaveProperty('tagName', 'MARK');
    expect(screen.getByText('Çeşme')).toHaveProperty('tagName', 'MARK');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByRole('searchbox')).toHaveFocus();
    await user.keyboard('grune');
    expect(await screen.findByText('grüne')).toHaveProperty('tagName', 'MARK');
    expect(screen.queryByText('İstanbul')).toBeNull();
  });

  it('shows a section whole when its name is what was searched, and a day by the time in its file', async () => {
    disk.ada['memory/2026-11-12-2100.md'] = '## Evening summary\n- All quiet\n';
    await open();
    const user = await find('prices');
    expect(part('Prices').getByRole('columnheader', { name: 'Plan' })).toBeInTheDocument();
    await user.keyboard('{Escape}2100');
    expect(screen.getByText('Evening summary')).toBeInTheDocument();
    expect(screen.getByText('All quiet')).toBeInTheDocument();
    await user.keyboard('1');
    expect(screen.getByRole('heading', { name: 'No line matches' })).toBeInTheDocument();
  });

  it('says that older notes were not searched, and searches them too', async () => {
    disk.ada['memory/2026-01-05.md'] = '- The first launch\n';
    await open();
    const user = await find('launch');
    await user.click(screen.getByRole('button', { name: 'Search them too' }));
    expect(await screen.findByRole('heading', { name: '3 lines mention launch' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Search them too' })).toBeNull();
  });
});

describe('editing as text', () => {
  it('opens a section with its heading, saves it byte for byte, and leads back', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Prices').getByRole('button', { name: 'Edit as text' }));
    const view = await openEditor('Text of Prices');
    expect(view.state.doc.toString()).toBe('## Prices\n| Plan | Price |\n|---|---|\n| Small | 9 |\n\n- Prices hold until May\n\n');
    typeInto(view, 'June', 'May');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(file()).toBe(MEMORY.replace('until May', 'until June')));
    await user.click(screen.getByRole('button', { name: 'Memory' }));
    expect(screen.getByText('Prices hold until June')).toBeInTheDocument();
  });

  it('says whose notes they are beside another agent’s chat', async () => {
    const user = userEvent.setup();
    const { rerender } = await open();
    await user.click(part('Prices').getByRole('button', { name: 'Edit as text' }));
    await openEditor('Text of Prices');
    expect(screen.getByText('MEMORY.md, Prices')).toBeInTheDocument();
    expect(screen.queryByText('Ada')).toBeNull();
    rerender(<Panel agentId="bo" />);
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('MEMORY.md, Prices')).toBeInTheDocument();
  });

  it('opens at a table that was pressed, and goes on under a new name when the heading is changed', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'Edit the table as text' }));
    const view = await openEditor('Text of Prices');
    expect(view.state.selection.main.head).toBe('## Prices\n'.length);
    typeInto(view, '## Costs', '## Prices');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await openEditor('Text of Costs');
    expect(file()).toBe(MEMORY.replace('## Prices', '## Costs'));
  });

  it('deletes one of two sections with the same name after asking, and brings it back', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Team', 1).getByRole('button', { name: 'Edit as text' }));
    await openEditor('Text of Team');
    await user.click(screen.getByRole('button', { name: 'Delete all of it' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Delete Team and its one line?' })).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(file()).toBe(MEMORY.slice(0, MEMORY.lastIndexOf('## Team'))));
    expect(toasts.map(({ text }) => text)).toEqual(['Team deleted.']);
    expect(screen.getAllByRole('region', { name: 'Team' })).toHaveLength(1);
    await act(async () => toasts[0].undo?.());
    await waitFor(() => expect(file()).toBe(MEMORY));
  });

  it('shows what somebody else wrote in the section meanwhile, and keeps both', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Prices').getByRole('button', { name: 'Edit as text' }));
    const view = await openEditor('Text of Prices');
    typeInto(view, 'until June', 'until May');
    disk.ada['MEMORY.md'] = MEMORY.replace('| Small | 9 |', '| Small | 1000 |');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/This section changed/)).toBeInTheDocument();
    expect(file()).not.toContain('June');
    await user.click(screen.getByRole('button', { name: 'Keep both' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(file()).toBe(MEMORY.replace('until May', 'until June').replace('| 9 |', '| 1000 |')));
  });

  it('writes only the rows that were changed, so a change below them survives without a question', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(part('Prices').getByRole('button', { name: 'Edit as text' }));
    const view = await openEditor('Text of Prices');
    typeInto(view, '| Small | 10 |', '| Small | 9 |');
    disk.ada['MEMORY.md'] = MEMORY.replace('until May', 'until July');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(file()).toBe(MEMORY.replace('until May', 'until July').replace('| 9 |', '| 10 |')));
    await waitFor(() => expect(view.state.doc.toString()).toContain('until July'));
  });
});

describe('states', () => {
  it('offers three sections to start with when there is nothing yet', async () => {
    const user = userEvent.setup();
    disk.ada = { 'MEMORY.md': '# MEMORY.md\n' };
    await open();
    expect(screen.getByRole('heading', { name: 'Ada remembers nothing yet' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Preferences/ }));
    expect(screen.getByRole('textbox', { name: 'Name of the new section' })).toHaveValue('Preferences');
    await user.type(screen.getByRole('textbox', { name: 'What should Ada remember?' }), 'Short answers{Enter}');
    await waitFor(() => expect(file()).toBe('# MEMORY.md\n\n## Preferences\n- Short answers\n'));
    expect(await screen.findByRole('region', { name: 'Preferences' })).toBeInTheDocument();
  });

  it('tells loading, failing and a failed reload apart, and keeps the notes through the last one', async () => {
    const user = userEvent.setup();
    fail = () => json({ ok: false, error: 'The gateway took longer than 10 seconds to answer.' }, 502);
    render(<Panel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Ada\'s memory did not loadThe gateway took longer than 10 seconds to answer.');
    fail = null;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Retry test fixed')).toBeInTheDocument();
    fail = () => json({ ok: false, error: 'No' }, 500);
    act(() => handleMemoryEvent({ event: 'memory.changed', data: { agentId: 'ada' }, ts: 1 }));
    expect(await screen.findByText(/Could not refresh. Showing saved memories./)).toBeInTheDocument();
    expect(screen.getByText('Retry test fixed')).toBeInTheDocument();
    fail = null;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not refresh/)).toBeNull());
  });

  it('says in place of the strip that the days are on another machine, and saves MEMORY.md all the same', async () => {
    const user = userEvent.setup();
    act(() => publishGatewayMethods(new Set(['chat.send', 'agents.files.get', 'agents.files.set'])));
    remote = true;
    await open();
    expect(screen.getByRole('heading', { name: 'What Ada remembers' })).toBeInTheDocument();
    expect(screen.getByText('The daily notes are on another machine and cannot be read from here.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Days with notes' })).toBeNull();
    await user.click(line('Prices hold until May'));
    await user.keyboard('!{Enter}');
    await waitFor(() => expect(file()).toContain('until May!'));
  });

  it('keeps the notice for a workspace inside an OpenClaw sandbox', async () => {
    act(() => {
      publishGatewayAnnouncesCapabilities(true);
      publishGatewayMethods(new Set(['chat.send', 'agents.files.get', 'agents.files.set']));
    });
    remote = true;
    render(<Panel />);
    expect(await screen.findByRole('heading', { name: 'Ada\'s workspace is in a sandbox' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Team' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  });

  it('shows the beginning of a day that was cut, and offers neither its end nor its text', async () => {
    const usual = route;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const res = await usual(url, init);
      const body = await res.json() as { days?: { file: string; cut?: boolean }[] };
      body.days?.forEach((day) => { if (day.file === '2026-11-23') day.cut = true; });
      return json(body, res.status);
    }));
    disk.ada['memory/2026-11-23.md'] = '- One\n- Tw';
    await open();
    const today = part('Monday 23 November');
    expect(today.getByText(/longer than what is shown here/)).toBeInTheDocument();
    expect(today.getAllByRole('button', { name: /^Edit:/ }).map((entry) => entry.textContent)).toEqual(['Edit: One']);
    expect(today.queryByRole('button', { name: 'Add a line' })).toBeNull();
    expect(today.queryByRole('button', { name: 'Edit as text' })).toBeNull();
  });

  it('asks for nothing while another tab is in view', async () => {
    const view = render(<Panel active={false} />);
    await act(async () => {});
    expect(reads).toHaveLength(0);
    view.rerender(<Panel />);
    expect(await screen.findByText('Retry test fixed')).toBeInTheDocument();
    expect(reads).toHaveLength(1);
  });

  it('follows the open chat until somebody picks a key', async () => {
    const user = userEvent.setup();
    const view = await open();
    view.rerender(<Panel agentId="bo" />);
    expect(await screen.findByText('Tests pass three times')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Ada' }));
    view.rerender(<Panel agentId="ada" />);
    view.rerender(<Panel agentId="bo" />);
    expect(screen.getByText('Retry test fixed')).toBeInTheDocument();
  });
});

describe('a memory picked in the command palette', () => {
  const ask = (item: Record<string, unknown>, nonce = 1) => ({ nonce, memory: { agent: 'ada', item } }) as PanelValue['request'];

  it('goes to the line and lights it, also when it stands under another one', async () => {
    const view = await open();
    view.rerender(<Panel request={ask({ type: 'item', text: 'and signs them' })} />);
    await waitFor(() => expect(line('Bo owns the **release** checks').closest('li')).toHaveAttribute('data-fresh'));
    expect(line('Bo owns the **release** checks')).toHaveFocus();
  });

  it('opens the day of a daily entry, and reads further back for it', async () => {
    disk.ada['memory/2026-03-02.md'] = '## Kickoff\n- It began\n';
    const view = await open();
    view.rerender(<Panel request={ask({ type: 'daily', date: '2026-03-02', text: 'Kickoff' })} />);
    expect(await screen.findByText('It began')).toBeInTheDocument();
  });

  it('says so when it is gone', async () => {
    const view = await open();
    view.rerender(<Panel request={ask({ type: 'item', text: 'Nobody wrote this' })} />);
    await waitFor(() => expect(toasts.map(({ text }) => text)).toEqual(['This memory has changed or is no longer available.']));
  });
});
