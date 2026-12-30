import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecApproval } from '@/features/attention/execApprovals';
import { pendingForSession } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { questionGateway } from '@/features/questions/testQuestions';
import { xhrThroughFetch } from '@/test/xhrThroughFetch';
import { FRESH } from '@/lib/freshPress';
import type { ChatNeeds } from './box/needs';
import { RunClock } from './components/RunClock';
import { clearComposerDrafts, composerDraftFor } from './composerDrafts';
import type { PendingInput } from './intervention';
import { MessageBox, type MessageBoxProps } from './MessageBox';
import type { Intervention } from './useIntervention';

const CHAT = 'agent:ada:main';
const mocks = vi.hoisted(() => ({
  gateway: { rpc: vi.fn<(method: string, params?: unknown) => Promise<unknown>>(async () => ({})), connectionState: 'connected' },
  voice: { state: 'idle', spoken: null as ((text: string) => void) | null },
}));

vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => ({ sessions: [], agentName: 'Ada', currentSession: 'agent:ada:main' }) }));
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => ({ sttInputMode: 'browser', sttProvider: 'browser' }) }));
vi.mock('@/contexts/GatewayContext', async (original) => ({ ...await original<object>(), useGateway: () => mocks.gateway, useGatewayOptional: () => mocks.gateway }));
vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: (spoken: (text: string) => void) => {
    mocks.voice.spoken = spoken;
    return { voiceState: mocks.voice.state, isStarting: false, interimTranscript: '', startRecording: vi.fn(), stopAndTranscribe: vi.fn(), discardRecording: vi.fn(), wakeWordEnabled: false, toggleWakeWord: vi.fn(), error: null, clearError: vi.fn() };
  },
}));
vi.mock('./components/useModelEffort', () => ({
  useModelEffort: () => ({
    modelOptions: [{ value: 'a', label: 'Harness - Model A' }], effortOptions: [{ value: 'medium', label: 'medium' }], selectedModel: 'a', selectedModelLabel: 'Model A',
    selectedEffort: 'medium', selectedEffortLabel: 'medium', handleModelChange: vi.fn(), handleEffortChange: vi.fn(), controlsDisabled: false, uiError: null,
  }),
}));

const size = { questionId: 'size', question: 'How big?', options: [{ label: 'Small', description: 'For one' }, { label: 'Large' }] };
const extras = { questionId: 'extras', question: 'What else?', multiSelect: true, options: [{ label: 'Lid' }, { label: 'Straw' }] };
const code = { questionId: 'code', question: 'What is the code?', isSecret: true, options: [] };
const asks = (questions: object[], more: object = {}) => ({ id: 'q', sessionKey: CHAT, createdAtMs: Date.now(), expiresAtMs: Date.now() + 700_000, questions, ...more });

const command = (more: Partial<ExecApproval> = {}): ExecApproval => ({
  id: 'ap', command: 'npm run deploy', sessionKey: CHAT, decisions: ['allow-once', 'deny'], createdAt: 1, ...more,
});
const wants = (approval: ExecApproval) => ({ kind: 'command' as const, id: approval.id, createdAt: approval.createdAt, command: approval });

type Shown = Partial<Omit<MessageBoxProps, 'needs'>> & { needs?: Partial<ChatNeeds> };

const forget = vi.fn();
const reload = vi.fn();
const onSend = vi.fn<MessageBoxProps['onSend']>(async () => ({ ok: true }));

function Box({ needs, ...props }: Shown) {
  const questions = useQuestionsContext();
  return (
    <MessageBox
      agentName="Ada"
      onSend={onSend}
      onAbort={vi.fn()}
      isGenerating={false}
      {...props}
      needs={{
        approvals: [], ended: [], commands: { forget, reload }, reloadPlugins: vi.fn(), ...needs,
        questions: questions ? pendingForSession({ prompts: questions.known ?? questions.state.prompts }, CHAT) : [],
      }}
    />
  );
}

async function show(props: Shown = {}, records: object[] = [], resolve?: Parameters<typeof questionGateway>[1]) {
  const gateway = questionGateway(records as Record<string, unknown>[], resolve);
  const start = Date.now() - 65_000;
  const host = (shown: Shown) => <RunClock start={start} visible><gateway.Provider sessionKey={CHAT}><Box {...shown} /></gateway.Provider></RunClock>;
  const view = render(host(props));
  if (records.length > 0) await screen.findByRole('button', { name: /^(Skip|Answer)$/ });
  await act(async () => {});
  return { gateway, change: (next: Shown) => view.rerender(host(next)) };
}

const field = () => screen.getByLabelText('Message input') as HTMLTextAreaElement;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const write = (text: string) => fireEvent.input(field(), { target: { value: text } });
const press = (key: string, target: Element = field(), more: object = {}) => fireEvent.keyDown(target, { key, ...more });
const lamp = () => document.querySelector('.box-lamp');
/** The filled buttons: there is one at a time. */
const filled = () => [...document.querySelectorAll('.box [data-variant="main"]')].map((element) => element.textContent);
const settle = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  clearComposerDrafts();
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  mocks.gateway.rpc.mockResolvedValue({});
  mocks.voice.state = 'idle';
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
});
afterEach(() => {
  act(() => clearComposerDrafts());
  vi.unstubAllGlobals();
});

const running = (more: Partial<Intervention> = {}): Intervention => ({
  rows: [], canStop: true, actions: () => [], act: vi.fn(), refresh: vi.fn(), hideNotice: vi.fn(), steered: new Set<string>(), ...more,
});

describe('what the box is for', () => {
  it('rests: a field for a message and Send', async () => {
    await show();
    expect(field()).toHaveAttribute('placeholder', 'Message Ada');
    expect(lamp()).toHaveAttribute('data-state', 'off');
    expect(filled()).toEqual(['Send']);
  });

  it('works: the equalizer, the clock and Stop, and Send stays in its place', async () => {
    const onAbort = vi.fn();
    await show({ isGenerating: true, onAbort, intervention: running() });
    expect(lamp()).toHaveAttribute('data-state', 'off');
    expect(field()).toHaveAttribute('placeholder', 'Follow up with Ada');
    expect(screen.getByText('1:05')).toBeInTheDocument();
    expect(screen.getByTestId('live-horizon')).toBeInTheDocument();
    fireEvent.click(button('Stop this reply'));
    expect(onAbort).toHaveBeenCalledOnce();
    expect(button('Send message')).toBeEnabled();
    write('one more thing');
    expect(button('Stop this reply')).toBeInTheDocument();
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('one more thing', undefined, undefined));
  });

  it('does not stop the reply with the second press on Send, and sends a held Enter once', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    FRESH.ms = 1000;
    try {
      const onAbort = vi.fn();
      await show({ isGenerating: true, onAbort, intervention: running() });
      vi.advanceTimersByTime(1500);
      write('and this');
      await settle();
      vi.advanceTimersByTime(1500);
      fireEvent.click(button('Send message'), { detail: 1 });
      await settle();
      // Send does not make way for Stop, so the second press finds an empty field
      fireEvent.click(button('Send message'), { detail: 2 });
      await settle();
      expect(onAbort).not.toHaveBeenCalled();
      write('and that');
      press('Enter', field(), { repeat: true });
      await settle();
      expect(onSend.mock.calls.map(([text]) => text)).toEqual(['and this']);
      press('Enter');
      await waitFor(() => expect(onSend.mock.calls.map(([text]) => text)).toEqual(['and this', 'and that']));
    } finally {
      FRESH.ms = 0;
      vi.useRealTimers();
    }
  });

  it('offers no Stop for a reply nobody may stop, and then sends', async () => {
    await show({ isGenerating: true, intervention: running({ canStop: false }) });
    expect(screen.queryByRole('button', { name: 'Stop this reply' })).toBeNull();
    expect(filled()).toEqual(['Send']);
  });

  it('draws no equalizer in performance mode', async () => {
    await show({ isGenerating: true, performanceMode: true });
    expect(screen.queryByTestId('live-horizon')).toBeNull();
  });

  it('failed: says so with a red lamp, and has one filled button', async () => {
    const again = vi.fn(async () => null);
    await show({ needs: { failure: { what: 'Inbox triage', at: Date.now() - 60_000, next: Date.now() + 60_000, again: { label: 'Run', press: again } } } });
    expect(lamp()).toHaveAttribute('data-state', 'error');
    expect(screen.getByRole('heading')).toHaveTextContent(/^Inbox triage failed /);
    expect(screen.getByText(/^It tries again by itself /)).toBeInTheDocument();
    expect(filled()).toEqual(['Run']);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(button('Run now'));
    await waitFor(() => expect(again).toHaveBeenCalledOnce());
  });

  it('says why a run did not start, and keeps Send filled when there is nothing to press', async () => {
    const { change } = await show({ needs: { failure: { what: 'Inbox triage', again: { label: 'Run', press: async () => 'The run did not start.' } } } });
    fireEvent.click(button('Run now'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The run did not start.');
    change({ needs: { failure: { what: 'The last run', reason: 'The model was busy' } } });
    expect(screen.getByText('The model was busy.')).toBeInTheDocument();
    expect(filled()).toEqual(['Send']);
  });

  it('retries the service failure once from the heading, never the draft, and reports missing files', async () => {
    const reason = 'The AI service needs a short break. Please try again in a few minutes.';
    const { promise, resolve } = Promise.withResolvers<{ ok: false; missing: string[]; rest: boolean }>();
    const send = vi.fn(() => promise);
    const at = new Date().setHours(4, 39, 0, 0);
    await show({ needs: { failure: { what: 'The last run', reason, at, retry: { sessionKey: CHAT, key: 'r1', send } } } });
    write('My unsent draft');
    expect(screen.getByRole('heading')).toHaveTextContent('The last run failed at 04:39');
    expect(screen.getByText(reason)).toBeVisible();
    expect(filled()).toEqual(['Retry']);
    const retry = button('Retry');
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith();
    await act(async () => { resolve({ ok: false, missing: ['plan.pdf'], rest: true }); });
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing was sent: plan.pdf is no longer available.');
    expect(field()).toHaveValue('My unsent draft');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps Retry unavailable without a verified turn or a connection, and removes it during a run', async () => {
    const failure = { what: 'The last run', retry: null };
    const { change } = await show({ needs: { failure } });
    expect(button('Retry')).toBeDisabled();
    expect(button('Retry')).toHaveAccessibleDescription(/verify the original message/);
    expect(filled()).toEqual(['Send']);
    const send = vi.fn(async () => ({ ok: true as const }));
    const known = { ...failure, retry: { sessionKey: CHAT, key: 'r1', send } };
    change({ needs: { failure: known, disconnected: true } });
    expect(button('Retry')).toBeDisabled();
    expect(button('Retry')).toHaveAccessibleDescription('Reconnect to retry.');
    fireEvent.click(button('Retry'));
    change({ needs: { failure: known }, isGenerating: true });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('can be done with a failure, and gives the focus to the field', async () => {
    const dismiss = vi.fn();
    const { change } = await show({ needs: { failure: { what: 'The last run', at: Date.now() - 60_000, dismiss } } });
    // Nothing to add and nothing to press: one line
    expect(document.querySelector('.ok-foot')).toBeNull();
    button('Dismiss').focus();
    fireEvent.click(button('Dismiss'));
    expect(dismiss).toHaveBeenCalledOnce();
    change({ needs: {} });
    expect(screen.queryByRole('heading')).toBeNull();
    await waitFor(() => expect(field()).toHaveFocus());
  });

  it('has the equalizer only while it works, and lets go of it the moment performance mode is on', async () => {
    const { change } = await show();
    expect(screen.queryByTestId('live-horizon')).toBeNull();
    change({ isGenerating: true, intervention: running() });
    expect(screen.getByTestId('live-horizon')).toBeInTheDocument();
    change({ isGenerating: true, intervention: running(), performanceMode: true });
    expect(screen.queryByTestId('live-horizon')).toBeNull();
  });
});

describe('a task to review', () => {
  const review = (more = {}) => ({ id: 't', words: 'One file changed.', approve: vi.fn(), sendBack: vi.fn(async () => true), ...more });

  it('approves, or sends back what is written', async () => {
    const task = review();
    await show({ needs: { review: task } });
    expect(lamp()).toHaveAttribute('data-state', 'operator');
    expect(field()).toHaveAttribute('placeholder', 'Or tell Ada what to change');
    expect(filled()).toEqual(['Approve']);
    write('Name the test after the bug');
    fireEvent.click(button('Send back'));
    await waitFor(() => expect(task.sendBack).toHaveBeenCalledWith('Name the test after the bug'));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(button('Approve'));
    await waitFor(() => expect(task.approve).toHaveBeenCalledOnce());
  });

  it('keeps the words when sending back fails, and still takes a command', async () => {
    await show({ needs: { review: review({ sendBack: async () => false }) } });
    write('Name the test after the bug');
    press('Enter');
    expect(await screen.findByText('The task was not sent back. Your words are still here.')).toBeInTheDocument();
    expect(field()).toHaveValue('Name the test after the bug');
    write('');
    write('/status now');
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/status now', undefined, undefined));
  });
});

describe('a question in the box', () => {
  it('takes the field for its own answer', async () => {
    const { gateway } = await show({ isGenerating: true, intervention: running() }, [asks([size])]);
    expect(lamp()).toHaveAttribute('data-state', 'operator');
    expect(field()).toHaveAttribute('placeholder', 'Or write your own answer');
    expect(screen.getByText('11 min left')).toBeInTheDocument();
    expect(screen.queryByTestId('live-horizon')).toBeNull();
    expect(filled()).toEqual(['Submit answer']);
    expect(button(/Submit answer/)).toBeDisabled();
    write('Medium');
    press('Enter');
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { size: ['Medium'] } } }]));
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(field()).toHaveValue(''));
    expect(field()).toHaveAttribute('placeholder', 'Follow up with Ada');
    // An answer is no message: Up does not bring it back
    expect(localStorage.getItem('nerve-input-history')).toBeNull();
  });

  it('is answered with a number and Enter, wherever the focus is', async () => {
    const { gateway } = await show({}, [asks([size])]);
    const need = screen.getByRole('region', { name: 'Ada asks a question' });
    expect(need).toHaveFocus();
    press('2', document.body);
    expect(screen.getByRole('radio', { name: /Large/ })).toBeChecked();
    press('Enter', need);
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { size: ['Large'] } } }]));
  });

  it('leaves the focus to somebody who is typing', async () => {
    const { gateway } = await show();
    field().focus();
    gateway.ask(asks([size]));
    expect(screen.getByRole('region', { name: 'Ada asks a question' })).toBeInTheDocument();
    expect(field()).toHaveFocus();
  });

  it('lets typing clear the pick, and a pick clear the field', async () => {
    await show({}, [asks([size])]);
    fireEvent.click(screen.getByRole('radio', { name: /Large/ }));
    write('Medium');
    expect(screen.getByRole('radio', { name: /Large/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Small/ }));
    expect(field()).toHaveValue('');
  });

  it('adds text to several picks', async () => {
    const { gateway } = await show({}, [asks([extras])]);
    fireEvent.click(screen.getByRole('checkbox', { name: /Lid/ }));
    write('a napkin');
    expect(screen.getByRole('checkbox', { name: /Lid/ })).toBeChecked();
    fireEvent.click(button(/Submit answer/));
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { extras: ['Lid', 'a napkin'] } } }]));
  });

  it('goes through several questions with one field', async () => {
    const { gateway } = await show({}, [asks([size, extras])]);
    expect(screen.getByRole('heading')).toHaveTextContent('1 of 2How big?');
    write('Medium');
    press('Enter');
    expect(screen.getByRole('heading')).toHaveTextContent('2 of 2What else?');
    expect(field()).toHaveValue('');
    write('a napkin');
    fireEvent.click(button('Back'));
    expect(field()).toHaveValue('Medium');
    fireEvent.click(button(/Next/));
    expect(field()).toHaveValue('a napkin');
    fireEvent.click(button(/Submit answer/));
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { size: ['Medium'], extras: ['a napkin'] } } }]));
  });

  it('goes through several requests with arrows', async () => {
    await show({}, [asks([size]), asks([extras], { id: 'p', createdAtMs: Date.now() + 5 })]);
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    write('Medium');
    fireEvent.click(button('Next question'));
    expect(screen.getByRole('heading')).toHaveTextContent('What else?');
    expect(field()).toHaveValue('');
    fireEvent.click(button('Previous question'));
    expect(field()).toHaveValue('Medium');
  });

  it('folds with Escape to one line, stops nothing, and keeps the answer', async () => {
    const stop = vi.fn();
    window.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !event.defaultPrevented) stop(); }, { once: true });
    await show({ isGenerating: true, intervention: running() }, [asks([size])]);
    write('Medium');
    press('Escape');
    expect(stop).not.toHaveBeenCalled();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByText('How big?')).toBeInTheDocument();
    expect(lamp()).toHaveAttribute('data-state', 'operator');
    // The box works as usual
    expect(field()).toHaveValue('');
    write('a message');
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('a message', undefined, undefined));
    fireEvent.click(button('Answer'));
    expect(field()).toHaveValue('Medium');
    expect(screen.getByRole('region', { name: 'Ada asks a question' })).toHaveFocus();
  });

  it('keeps pick and text when sending fails, and says why', async () => {
    await show({}, [asks([size])], async () => { throw new Error('the socket closed'); });
    write('Medium');
    press('Enter');
    expect(await screen.findByRole('alert')).toHaveTextContent('The answer was not accepted: the socket closed');
    expect(field()).toHaveValue('Medium');
  });

  it('stays in sight with what was written while the line is down, and can be answered after it', async () => {
    const gateway = questionGateway([asks([size])] as Record<string, unknown>[]);
    const at = (connection: 'connected' | 'reconnecting', epoch: number) => (
      <gateway.Provider sessionKey={CHAT} connection={connection} epoch={epoch}><Box needs={{ disconnected: connection !== 'connected' }} /></gateway.Provider>
    );
    const { rerender } = render(at('connected', 1));
    await screen.findByRole('button', { name: 'Skip' });
    write('Medium');
    rerender(at('reconnecting', 1));
    expect(screen.getByText('How big?')).toBeInTheDocument();
    expect(field()).toHaveValue('Medium');
    expect(screen.getByRole('radio', { name: /Large/ })).toBeDisabled();
    expect(screen.getByText('Not connected. You can write on, and send your answer once the line is back.')).toBeInTheDocument();
    // What is written meanwhile stays with the rest
    write('Medium, please');
    expect(field()).toHaveValue('Medium, please');
    press('Enter');
    rerender(at('connected', 2));
    await waitFor(() => expect(button(/Submit answer/)).toBeEnabled());
    expect(field()).toHaveValue('Medium, please');
    expect(screen.queryByText(/^Not connected/)).toBeNull();
    press('Enter');
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { size: ['Medium, please'] } } }]));
  });

  it('still takes a command after a slash', async () => {
    const { gateway } = await show({}, [asks([size])]);
    fireEvent.click(screen.getByRole('radio', { name: /Large/ }));
    write('/status now');
    expect(screen.getByRole('radio', { name: /Large/ })).toBeChecked();
    expect(button('Send message')).toBeEnabled();
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/status now', undefined, undefined));
    expect(gateway.sent()).toEqual([]);
    expect(button(/Submit answer/)).toBeInTheDocument();
  });

  it('can only be read on a connection that may not answer', async () => {
    await show({ needs: { readOnlyQuestions: true } }, [asks([size])]);
    expect(screen.getByRole('radio', { name: /Large/ })).toBeDisabled();
    expect(screen.getByText('This connection cannot answer questions. Answer in OpenClaw.')).toBeInTheDocument();
    write('a message');
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('a message', undefined, undefined));
  });

  it('puts speech into the answer, to be checked first', async () => {
    const { gateway } = await show({}, [asks([size])]);
    act(() => mocks.voice.spoken!('something in between'));
    expect(field()).toHaveValue('something in between');
    expect(screen.getByText('Your words are in the answer below. Check them, then submit.').closest('[role="status"]')).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    expect(gateway.sent()).toEqual([]);
  });
});

describe('a file that is not ready', () => {
  const pickSlowly = () => {
    xhrThroughFetch();
    vi.stubGlobal('fetch', vi.fn((url: string) => (url.includes('upload-config') ? Promise.resolve({ ok: false }) : new Promise(() => {}))));
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: () => {} }));
    return () => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] } });
  };

  it('holds a message to an agent that is working, and queues nothing for later', async () => {
    const pick = pickSlowly();
    await show({ isGenerating: true, intervention: running() });
    write('and look at this');
    pick();
    press('Enter');
    press('Enter', field(), { metaKey: true });
    fireEvent.click(button('Send message'));
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(button('Cancel shot.png'));
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('and look at this', undefined, undefined));
  });

  it('does not deny the command that waits, because no message goes out in its place', async () => {
    const pick = pickSlowly();
    await show({ needs: { approvals: [wants(command())] } });
    write('do this instead');
    pick();
    press('Enter');
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    expect(mocks.gateway.rpc.mock.calls.filter(([method]) => method.includes('approval'))).toEqual([]);
  });

  it('takes no Enter for the open question in the moment a file comes in', async () => {
    pickSlowly();
    const { gateway } = await show({}, [asks([size])]);
    write('Medium');
    const file = new File(['x'], 'shot.png', { type: 'image/png' });
    const paste = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], getData: () => '' },
    });
    // Both happen before anything is drawn again
    act(() => {
      document.dispatchEvent(paste);
      press('Enter');
    });
    expect(screen.getByText('shot.png')).toBeInTheDocument();
    await settle();
    expect(gateway.sent()).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    expect(field()).toHaveValue('Medium');
  });
});

describe('a draft and a question', () => {
  it('stays a draft when the question comes, until somebody says that it is the answer', async () => {
    const { gateway } = await show();
    write('while I have you');
    gateway.ask(asks([size], { questions: [{ ...size, defaultAnswers: ['Large'] }] }));
    expect(field()).toHaveValue('while I have you');
    expect(screen.getByText('The question changed. Your draft is still here.')).toBeInTheDocument();
    // Enter meant the draft, so it does not send what is picked
    press('Enter');
    await settle();
    expect(gateway.sent()).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(button('Use for this question'));
    expect(field()).toHaveValue('while I have you');
    press('Enter');
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { size: ['while I have you'] } } }]));
  });

  it('steps aside for an answer and comes back after it', async () => {
    const { gateway } = await show();
    write('while I have you');
    gateway.ask(asks([size]));
    fireEvent.click(button('Write an answer instead'));
    expect(field()).toHaveValue('');
    write('Medium');
    press('Enter');
    await waitFor(() => expect(gateway.sent()).toHaveLength(1));
    await waitFor(() => expect(field()).toHaveValue('while I have you'));
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('while I have you', undefined, undefined));
  });

  it('gets the words of an answer whose question ended elsewhere, and sends them nowhere by itself', async () => {
    const { gateway } = await show({}, [asks([size])]);
    write('Medium');
    gateway.over('q', 'answered', { size: ['Large'] });
    expect(field()).toHaveValue('Medium');
    press('Enter');
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(button('Use as a new message'));
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Medium', undefined, undefined));
  });
});

describe('a private answer', () => {
  const secret = 'private-example-4711';
  const everywhere = () => [document.documentElement.outerHTML, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), JSON.stringify(composerDraftFor(CHAT).read())];

  it('is typed into a masked field, and is nowhere but in what is sent', async () => {
    const { gateway } = await show({}, [asks([code])]);
    const masked = screen.getByLabelText('Private answer');
    expect(masked).toHaveAttribute('type', 'password');
    expect(screen.queryByLabelText('Message input')).toBeNull();
    expect(button('Attach photos or files')).toBeDisabled();
    expect(button('Start voice input')).toBeDisabled();
    fireEvent.input(masked, { target: { value: secret } });
    expect(masked).toHaveValue(secret);
    for (const place of everywhere()) expect(place).not.toContain(secret);
    press('Enter', masked);
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { code: [secret] } } }]));
    await waitFor(() => expect(field()).toHaveValue(''));
    for (const place of everywhere()) expect(place).not.toContain(secret);
    expect(JSON.stringify(gateway.api().state)).not.toContain(secret);
    press('ArrowUp');
    expect(field()).toHaveValue('');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('is gone when its question ends, and does not come back as a draft', async () => {
    const { gateway } = await show({}, [asks([code])]);
    fireEvent.input(screen.getByLabelText('Private answer'), { target: { value: secret } });
    gateway.over('q', 'expired');
    expect(field()).toHaveValue('');
    for (const place of [...everywhere(), JSON.stringify(gateway.api().state)]) expect(place).not.toContain(secret);
  });

  it('may start with a slash, and leaves a draft alone', async () => {
    const { gateway } = await show();
    write('while I have you');
    gateway.ask(asks([code]));
    expect(field()).toHaveValue('while I have you');
    expect(screen.queryByRole('button', { name: 'Use for this question' })).toBeNull();
    fireEvent.click(button('Write an answer instead'));
    const masked = screen.getByLabelText('Private answer');
    fireEvent.input(masked, { target: { value: '/etc/key' } });
    press('Enter', masked);
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { code: ['/etc/key'] } } }]));
    await waitFor(() => expect(field()).toHaveValue('while I have you'));
  });

  it('keeps the cursor in the field that takes its place', async () => {
    const { gateway } = await show();
    field().focus();
    gateway.ask(asks([code]));
    expect(screen.getByLabelText('Private answer')).toHaveFocus();
    gateway.over('q', 'cancelled');
    expect(field()).toHaveFocus();
  });

  it('is not carried over to the next private question', async () => {
    const { gateway } = await show({}, [asks([code, { ...code, questionId: 'pin', question: 'And the PIN?' }])]);
    const secret = () => screen.getByLabelText('Private answer') as HTMLInputElement;
    fireEvent.input(secret(), { target: { value: 'first secret' } });
    fireEvent.keyDown(secret(), { key: 'Enter' });
    expect(await screen.findByText('And the PIN?')).toBeInTheDocument();
    expect(secret().value).toBe('');
    fireEvent.input(secret(), { target: { value: 'second secret' } });
    fireEvent.keyDown(secret(), { key: 'Enter' });
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q', answers: { answers: { code: ['first secret'], pin: ['second secret'] } } }]));
  });
});

describe('a command that needs an OK', () => {
  const ok = (more: Partial<ExecApproval> = {}, rest: Partial<ChatNeeds> = {}) => ({ needs: { approvals: [wants(command(more))], ...rest } });
  const resolved = () => mocks.gateway.rpc.mock.calls.filter(([method]) => method === 'exec.approval.resolve').map(([, params]) => params);

  it('stands whole in the box, with one blue button', async () => {
    await show(ok({ warning: 'It replaces what is there now.', cwd: '/srv/app', host: 'gateway' }));
    expect(screen.getByRole('heading')).toHaveTextContent('Ada wants to run a command');
    expect(screen.getByLabelText('Command')).toHaveTextContent('npm run deploy');
    expect(screen.getByText('It replaces what is there now.')).toBeInTheDocument();
    expect(screen.queryByText(/srv/)).toBeNull();
    expect(field()).toHaveAttribute('placeholder', 'Or tell Ada what to do instead');
    expect(filled()).toEqual(['Allow once']);
    expect(screen.queryByRole('button', { name: 'More ways to allow it' })).toBeNull();
  });

  it('stays in sight while the line is down, and takes no answer', async () => {
    await show(ok({}, { disconnected: true }));
    expect(screen.getByLabelText('Command')).toHaveTextContent('npm run deploy');
    expect(button('Allow once')).toBeDisabled();
    expect(button('Deny')).toBeDisabled();
  });

  it('offers Send and no Stop while the run waits for the answer', async () => {
    await show({ ...ok(), isGenerating: true, intervention: running() });
    expect(screen.queryByRole('button', { name: 'Stop this reply' })).toBeNull();
    expect(button('Send message')).toHaveAttribute('data-variant', 'outline');
  });

  it('names folder and host when the gateway warns of nothing', async () => {
    await show(ok({ cwd: '/srv/app', host: 'gateway' }));
    expect(screen.getByText('/srv/app').closest('p')).toHaveTextContent('Runs in /srv/app on gateway');
  });

  it.each([['Allow once', 'allow-once'], ['Deny', 'deny']])('sends %s at once', async (name, decision) => {
    await show(ok());
    fireEvent.click(button(name));
    await waitFor(() => expect(resolved()).toEqual([{ id: 'ap', decision }]));
    await waitFor(() => expect(forget).toHaveBeenCalledWith('ap'));
  });

  it('hands the focus to the field when it goes away', async () => {
    const { change } = await show(ok());
    button('Allow once').focus();
    fireEvent.click(button('Allow once'));
    await waitFor(() => expect(forget).toHaveBeenCalled());
    change({});
    await waitFor(() => expect(field()).toHaveFocus());
  });

  it('keeps Always allow behind an arrow, when the gateway offers it', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    await show(ok({ decisions: ['allow-once', 'allow-always', 'deny'] }));
    press('Enter', button('More ways to allow it'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Always allow' }));
    await waitFor(() => expect(resolved()).toEqual([{ id: 'ap', decision: 'allow-always' }]));
  });

  it('answers only what stood there when it was pressed', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    FRESH.ms = 1000;
    try {
      const { change } = await show(ok({ id: 'one' }));
      vi.advanceTimersByTime(1500);
      fireEvent.click(button('Allow once'), { detail: 1 });
      await settle();
      change(ok({ id: 'two', command: 'npm run db:migrate' }));
      vi.advanceTimersByTime(150);
      fireEvent.click(button('Allow once'), { detail: 2 });
      vi.advanceTimersByTime(600);
      fireEvent.click(button('Deny'), { detail: 1 });
      await settle();
      expect(resolved()).toEqual([{ id: 'one', decision: 'allow-once' }]);
      vi.advanceTimersByTime(500);
      fireEvent.click(button('Allow once'), { detail: 1 });
      await settle();
      expect(resolved().at(-1)).toEqual({ id: 'two', decision: 'allow-once' });
    } finally {
      FRESH.ms = 0;
      vi.useRealTimers();
    }
  });

  it('is not denied by a message that was going out as it came up', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    FRESH.ms = 1000;
    try {
      const { change } = await show();
      vi.advanceTimersByTime(1500);
      write('one more thing');
      change(ok());
      await settle();
      press('Enter');
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('one more thing', undefined, undefined));
      expect(resolved()).toEqual([]);
    } finally {
      FRESH.ms = 0;
      vi.useRealTimers();
    }
  });

  it('is denied before a text goes out in its place', async () => {
    const order: string[] = [];
    mocks.gateway.rpc.mockImplementation(async (method) => { order.push(method); return {}; });
    onSend.mockImplementationOnce(async (text) => { order.push(text); return { ok: true }; });
    await show(ok());
    write('Show me the diff first');
    press('Enter');
    await waitFor(() => expect(order).toEqual(['exec.approval.resolve', 'Show me the diff first']));
    expect(resolved()).toEqual([{ id: 'ap', decision: 'deny' }]);
  });

  it('sends to the chat of the press when another one opens before the command is denied', async () => {
    let denied: (answer: unknown) => void = () => {};
    mocks.gateway.rpc.mockImplementation(async () => new Promise((resolve) => { denied = resolve; }));
    const { change } = await show(ok());
    write('use the preview server');
    press('Enter');
    const toAnother = vi.fn(async () => ({ ok: true as const }));
    change({ onSend: toAnother });
    await act(async () => { denied({}); });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('use the preview server', undefined, undefined));
    expect(toAnother).not.toHaveBeenCalled();
  });

  it('keeps the text and the command when it could not be denied', async () => {
    mocks.gateway.rpc.mockRejectedValue(new Error('timeout'));
    await show(ok());
    write('Show me the diff first');
    press('Enter');
    expect(await screen.findByText('This was not sent, because the command before it could not be denied.')).toBeInTheDocument();
    expect(field()).toHaveValue('Show me the diff first');
    expect(screen.getByRole('alert')).toHaveTextContent('The command still waits: timeout');
    expect(onSend).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
  });

  it('lets a command after a slash through without an answer to it', async () => {
    await show(ok());
    write('/status now');
    press('Enter');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/status now', undefined, undefined));
    expect(resolved()).toEqual([]);
  });

  it('says for six seconds that it was answered elsewhere, or that time ran out', async () => {
    vi.useFakeTimers();
    try {
      const gateway = questionGateway();
      const view = (ended: ChatNeeds['ended']) => <gateway.Provider sessionKey={CHAT}><Box needs={{ ended }} /></gateway.Provider>;
      const { rerender } = render(view([{ approval: command(), end: 'allowed', at: Date.now(), here: false }]));
      expect(screen.getByText('The command was allowed elsewhere.')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(5_900); });
      expect(screen.getByText('The command was allowed elsewhere.')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.queryByText('The command was allowed elsewhere.')).toBeNull();
      rerender(view([{ approval: command({ id: 'other' }), end: 'expired', at: Date.now(), here: false }]));
      expect(screen.getByText('Time ran out, so the command did not run.')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says nothing of that after an answer from here', async () => {
    const { change } = await show(ok());
    fireEvent.click(button('Allow once'));
    await waitFor(() => expect(forget).toHaveBeenCalled());
    change({ needs: { ended: [{ approval: command(), end: 'allowed', at: Date.now(), here: true }] } });
    expect(screen.queryByText(/The command was allowed/)).toBeNull();
  });

  it('goes through several with arrows', async () => {
    await show({ needs: { approvals: [wants(command()), wants(command({ id: 'b', command: 'rm -r build' }))] } });
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    fireEvent.click(button('Next command'));
    expect(screen.getByLabelText('Command')).toHaveTextContent('rm -r build');
    fireEvent.click(button('Deny'));
    await waitFor(() => expect(resolved()).toEqual([{ id: 'b', decision: 'deny' }]));
  });

  it('comes before a question, which stands below it as one line', async () => {
    const { gateway } = await show(ok(), [asks([size])]);
    expect(filled()).toEqual(['Allow once']);
    const folded = screen.getByRole('group', { name: 'Ada asks a question' });
    expect(within(folded).getByText('How big?')).toBeInTheDocument();
    fireEvent.click(within(folded).getByRole('button', { name: 'Answer' }));
    expect(filled()).toEqual(['Submit answer']);
    expect(screen.queryByLabelText('Command')).toBeNull();
    write('Medium');
    press('Enter');
    await waitFor(() => expect(gateway.sent()).toHaveLength(1));
    expect(resolved()).toEqual([]);
    await waitFor(() => expect(screen.getByLabelText('Command')).toBeInTheDocument());
  });
});

describe('messages that wait', () => {
  const waits = (state: PendingInput['state'], more: Partial<PendingInput> = {}): PendingInput => ({ id: state, runId: state, preview: `The ${state} one`, attachments: 0, state, tools: [], ...more });

  it('stand above the field, each with what will happen and what can be done', async () => {
    const steer = vi.fn();
    const rows = [
      waits('queued', { attachments: 2 }), waits('waiting', { now: 'blocked', tools: ['browser'] }), waits('cancelled'), waits('revoked'), waits('unknown', { locked: true }),
    ];
    await show({
      isGenerating: true,
      intervention: running({ rows, act: steer, actions: ({ state }) => (state === 'queued' ? ['steer'] : state === 'cancelled' ? ['dismiss'] : []) }),
    });
    const list = screen.getByRole('region', { name: 'Your waiting messages' });
    for (const words of ['Goes in when this reply ends', '2 attached', 'Waiting for browser to finish safely.', 'Cancelled', 'Cancelled, access changed', 'Waiting for a delivery receipt. Do not resend.']) {
      expect(within(list).getByText(words)).toBeInTheDocument();
    }
    expect(within(list).getAllByRole('button').map((element) => element.textContent)).toEqual(['Steer', 'Dismiss', 'Check status']);
    fireEvent.click(within(list).getByRole('button', { name: 'Steer' }));
    expect(steer).toHaveBeenCalledWith(rows[0], 'steer');
  });

  it('are nowhere when there are none', async () => {
    await show({ isGenerating: true, intervention: running() });
    expect(screen.queryByRole('region', { name: 'Your waiting messages' })).toBeNull();
  });
});
