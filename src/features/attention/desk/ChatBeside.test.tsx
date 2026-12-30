/** The chat beside the Desk: what it reads, what it follows, where its words go, and that it leaves Chat alone. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearComposerDrafts, composerDraftFor } from '@/features/chat/composerDrafts';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from '@/features/questions/questionModel';
import { noteDeletedChats } from '@/features/sessions/sessionDeletion';
import { resetSkills } from '@/features/workspace/hooks/useSkills';
import type { GatewayEvent, Session } from '@/types';
import { NOTHING_ON_THE_WAY, publishOnTheWay } from '../onTheWay';
import { createInlineReplies } from '../useInlineReplies';
import { ChatBeside } from './ChatBeside';
import { InDesk } from './InDesk';
import { testEnv } from './testEnv';

const CHAT = 'agent:forge:subagent:audit';
const NOW = Date.now();
type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const listeners = new Set<(event: GatewayEvent) => void>();
let history: unknown[] = [];
let approvals: unknown[] = [];
let sessions: Session[] = [];
const rpc = vi.fn<Rpc>();
const gateway = {
  connectionState: 'connected', connectionEpoch: 1, rpc, methods: new Set(['exec.approval.list', 'exec.approval.resolve']), nativeAttention: null,
  subscribe: (listener: (event: GatewayEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
const setFreeText = vi.fn();
let prompts: Record<string, QuestionPrompt> = {};
let drafts: Record<string, unknown> = {};
const markSessionRead = vi.fn();
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ sessions, agentStatus: {}, busyState: {}, agentName: 'Atlas', markSessionRead }) }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => ({ state: { ...EMPTY_QUESTIONS_STATE, prompts, drafts }, setFreeText, setStep: vi.fn(), toggleOption: vi.fn(), dismissNotice: vi.fn(), readTyped: () => false }),
  useAskedQuestions: () => ({ prompts, known: prompts, historyRedactions: [], canResolve: true }),
}));
// Chat holds which chat is open there. A pane that so much as asked for it would break here
vi.mock('@/contexts/ChatContext', () => ({ useChat: () => { throw new Error('the pane must not touch the chat in Chat'); } }));

const emit = (event: string, payload: unknown) => act(() => { for (const listener of [...listeners]) listener({ type: 'event', event, payload } as GatewayEvent); });
const said = (role: 'user' | 'assistant', text: string, ago: number) => ({ role, content: [{ type: 'text', text }], timestamp: NOW - ago * 1000 });
const question: QuestionPrompt = {
  id: 'q1', agentId: 'forge', sessionKey: CHAT, createdAtMs: NOW - 60_000, expiresAtMs: NOW + 600_000, status: 'pending',
  questions: [{ questionId: 'db', header: 'Database', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'Another' }] }],
};

function show(over: Partial<Parameters<typeof ChatBeside>[0]> = {}) {
  const onClose = vi.fn();
  const onAnswer = vi.fn();
  const env = testEnv({ replies: { store: createInlineReplies({ rpc: rpc as never, subscribe: gateway.subscribe }), connected: true, connecting: false } });
  const board = { slotCount: 0, agentCount: 0, groups: [], idle: [], waiting: 0 };
  const ui = (more = {}) => <InDesk env={env}><ChatBeside sessionKey={CHAT} active board={board} onClose={onClose} onAnswer={onAnswer} {...over} {...more} /></InDesk>;
  const view = render(ui());
  return { ...view, onClose, onAnswer, env, again: (more: object) => view.rerender(ui(more)) };
}
const field = () => screen.getByRole('textbox', { name: 'Reply to Forge' });
const write = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.keyDown(field(), { key: 'Enter' });
};
const asked = (method: string) => rpc.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

beforeEach(() => {
  listeners.clear();
  prompts = {};
  drafts = {};
  approvals = [];
  sessions = [{ sessionKey: CHAT }];
  history = [said('user', 'Audit the funnel', 120), said('assistant', 'Two steps lose most people.', 60)];
  setFreeText.mockReset();
  rpc.mockReset();
  rpc.mockImplementation(async (method, params) => {
    if (method === 'chat.history') return { messages: history, hasMore: false };
    if (method === 'chat.send') return { runId: params.idempotencyKey, status: 'started' };
    if (method === 'exec.approval.list') return approvals;
    return {};
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSkills();
});

describe('the chat beside the Desk', () => {
  it('reads the skills of the agent a chat belongs to, also where only its parent names that agent', async () => {
    const skills = vi.fn(async (url: string) => Response.json(String(url).startsWith('/api/skills')
      ? { ok: true, skills: [{ name: 'review-pr', description: '', emoji: '', eligible: true, disabled: false, blockedByAllowlist: false }] } : {}));
    vi.stubGlobal('fetch', skills);
    sessions = [
      { sessionKey: 'custom-direct-key', parentSessionKey: 'custom-parent' },
      { sessionKey: 'custom-parent', parentSessionKey: 'agent:forge:main' },
    ];
    history = [said('user', 'Use $review-pr here', 60)];
    const { container } = show({ sessionKey: 'custom-direct-key' });
    await waitFor(() => expect(container.querySelector('.md-chip-skill')).toHaveTextContent('$review-pr'));
    expect(skills.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/skills'))).toEqual(['/api/skills?agentId=forge']);
    expect(field()).toBeInTheDocument();
  });

  it('reads the chat it is about, by itself, and says whose it is', async () => {
    const { env } = show();
    expect(await screen.findByText('Two steps lose most people.')).toBeInTheDocument();
    expect(asked('chat.history').every(({ sessionKey }) => sessionKey === CHAT)).toBe(true);
    expect(screen.getByRole('heading', { level: 2, name: 'Forge' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Chat' }));
    expect(env.onOpen).toHaveBeenCalledWith({ type: 'session', key: CHAT });
  });

  it('follows its own run as it writes, and no other chat', async () => {
    show();
    await screen.findByText('Two steps lose most people.');
    emit('chat', { sessionKey: 'agent:scout:main', runId: 'r0', state: 'delta', seq: 1, deltaText: 'Something else.' });
    emit('chat', { sessionKey: CHAT, runId: 'r1', state: 'delta', seq: 1, deltaText: 'Looking at step two.' });
    expect(await screen.findByText(/Looking at step two\./)).toBeInTheDocument();
    expect(screen.queryByText(/Something else/)).toBeNull();
  });

  it('sends a message into that chat, shows it at once, and reads the chat again', async () => {
    show();
    await screen.findByText('Two steps lose most people.');
    const reads = asked('chat.history').length;
    write('Which two?');
    expect(screen.getByText('Which two?', { selector: ':not(textarea)' })).toBeInTheDocument();
    await waitFor(() => expect(asked('chat.send')).toEqual([expect.objectContaining({ sessionKey: CHAT, message: 'Which two?' })]));
    await waitFor(() => expect(field()).toHaveValue(''));
    await waitFor(() => expect(asked('chat.history').length).toBeGreaterThan(reads));
  });

  it('keeps the words when they could not be sent, and says why', async () => {
    show();
    await screen.findByText('Two steps lose most people.');
    rpc.mockImplementation(async (method) => { if (method === 'chat.send') throw new Error('gateway closed'); return method === 'chat.history' ? { messages: history, hasMore: false } : []; });
    write('Which two?');
    expect(await screen.findByRole('alert')).toHaveTextContent('gateway closed');
    expect(field()).toHaveValue('Which two?');
  });

  it('puts the words into the answer while a question waits there, and hands that on to wait for Undo', async () => {
    prompts = { q1: question };
    const { onAnswer, again } = show();
    await screen.findByText('Two steps lose most people.');
    fireEvent.change(field(), { target: { value: 'Postgres' } });
    expect(setFreeText).toHaveBeenCalledWith('q1', 'db', 'Postgres');
    drafts = { q1: { db: { selected: [], freeText: 'Postgres' } } };
    again({});
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(onAnswer).toHaveBeenCalledWith(question);
    expect(asked('chat.send')).toEqual([]);

    // Its answer is on its way, so nobody asks any more: the field is a plain one again
    prompts = {};
    again({});
    write('And note it down.');
    await waitFor(() => expect(asked('chat.send')).toHaveLength(1));
  });

  it('denies a command that waits there before it sends other words, and sends nothing when it cannot', async () => {
    approvals = [{ id: 'a1', createdAtMs: NOW - 1000, expiresAtMs: NOW + 600_000, request: { command: 'npm run deploy', agentId: 'forge', sessionKey: CHAT, allowedDecisions: ['allow-once', 'deny'] } }];
    show();
    await screen.findByText('Two steps lose most people.');
    await waitFor(() => expect(asked('exec.approval.list').length).toBeGreaterThan(0));
    await act(async () => { await Promise.resolve(); });
    write('Wait with that.');
    await waitFor(() => expect(asked('chat.send')).toHaveLength(1));
    const order = rpc.mock.calls.map(([method]) => method);
    expect(asked('exec.approval.resolve')).toEqual([expect.objectContaining({ id: 'a1', decision: 'deny' })]);
    expect(order.indexOf('exec.approval.resolve')).toBeLessThan(order.indexOf('chat.send'));
  });

  it('sends what was decided for this chat first, and does not take it back with a denial', async () => {
    approvals = [{ id: 'a2', createdAtMs: NOW - 1000, expiresAtMs: NOW + 600_000, request: { command: 'npm run deploy', agentId: 'forge', sessionKey: CHAT, allowedDecisions: ['allow-once', 'deny'] } }];
    const { env } = show();
    await screen.findByText('Two steps lose most people.');
    await act(async () => { await Promise.resolve(); });
    // The Desk allowed it, and the time for Undo is not over
    act(() => publishOnTheWay({ ...NOTHING_ON_THE_WAY, commands: new Set(['a2']) }));
    const order: string[] = [];
    env.replies.store.setBefore((chat) => { order.push(chat); return order.length === 1 ? rpc('exec.approval.resolve', { id: 'a2', decision: 'allow-once' }).then(() => null) : null; });
    write('Tell me when it is up.');
    write('Tell me when it is up.');
    await waitFor(() => expect(asked('chat.send')).toHaveLength(1));
    expect(asked('exec.approval.resolve')).toEqual([{ id: 'a2', decision: 'allow-once' }]);
    const methods = rpc.mock.calls.map(([method]) => method);
    expect(methods.indexOf('exec.approval.resolve')).toBeLessThan(methods.indexOf('chat.send'));
    expect(order[0]).toBe(CHAT);
    act(() => publishOnTheWay(NOTHING_ON_THE_WAY));
  });

  it('sends no message when what was decided before it did not go through', async () => {
    const { env } = show();
    await screen.findByText('Two steps lose most people.');
    env.replies.store.setBefore(async () => 'Could not allow: not connected');
    write('Tell me when it is up.');
    expect(await screen.findByRole('alert')).toHaveTextContent('This was not sent, because what you decided before it did not go through. Could not allow: not connected');
    expect(asked('chat.send')).toEqual([]);
    expect(field()).toHaveValue('Tell me when it is up.');
  });

  it('gives the words to the message box of their chat when it was closed meanwhile, and nothing to a deleted chat', async () => {
    const { env, unmount } = show();
    await screen.findByText('Two steps lose most people.');
    const settled = vi.fn<(why: string | null) => void>();
    env.replies.store.setBefore(() => new Promise((done) => { settled.mockImplementation(done); }));
    write('Tell me when it is up.');
    await act(async () => { await Promise.resolve(); });
    unmount();
    await act(async () => { settled('Could not allow: not connected'); });
    expect(composerDraftFor(CHAT).read()).toMatchObject({ text: 'Tell me when it is up.', attachmentError: expect.stringContaining('This was not sent') });
    clearComposerDrafts();

    const again = show();
    await screen.findByText('Two steps lose most people.');
    again.env.replies.store.setBefore(() => new Promise((done) => { settled.mockImplementation(done); }));
    write('And this.');
    await act(async () => { await Promise.resolve(); });
    again.unmount();
    noteDeletedChats([CHAT]);
    await act(async () => { settled(null); });
    expect(asked('chat.send')).toEqual([]);
  });

  it('closes on Escape from anywhere in it, and with its button', async () => {
    const { onClose } = show();
    await screen.findByText('Two steps lose most people.');
    field().focus();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close the chat' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('says that it could not be read, and tries again', async () => {
    rpc.mockImplementation(async (method) => { if (method === 'chat.history') throw new Error('timed out'); return []; });
    show();
    const note = await screen.findByRole('alert');
    expect(note).toHaveTextContent('This chat could not be read (timed out).');
    rpc.mockImplementation(async (method) => (method === 'chat.history' ? { messages: history, hasMore: false } : []));
    fireEvent.click(within(note).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Two steps lose most people.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rests while the Desk is off screen, and reads what came meanwhile when it is back', async () => {
    const { again } = show();
    await screen.findByText('Two steps lose most people.');
    again({ active: false });
    const reads = asked('chat.history').length;
    emit('chat', { sessionKey: CHAT, runId: 'r1', state: 'final', seq: 1, message: 'Done.' });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 200); }); });
    expect(asked('chat.history')).toHaveLength(reads);
    again({ active: true });
    await waitFor(() => expect(asked('chat.history')).toHaveLength(reads + 1));
  });
});
