import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuestionForm } from './QuestionControls';
import { pendingForSession } from './questionModel';
import { useQuestionsContext } from './QuestionsContext';
import { lifestyleRecord } from './testFixtures';
import { questionGateway } from './testQuestions';
import { useQuestionControl } from './useQuestionControl';

const CHAT = 'agent:lifestyle:main';

function Form({ everywhere, disabled }: { everywhere?: boolean; disabled?: boolean }) {
  const questions = useQuestionsContext();
  const control = useQuestionControl(questions ? pendingForSession(questions.state, CHAT) : [], { disabled });
  if (!control) return <p>Nothing asked</p>;
  return (
    <QuestionForm control={control} everywhere={everywhere}>
      <h2>{control.question.question}</h2>
    </QuestionForm>
  );
}

async function show(records: Record<string, unknown>[], props: { everywhere?: boolean; disabled?: boolean } = {}, resolve?: Parameters<typeof questionGateway>[1]) {
  const gateway = questionGateway(records, resolve);
  render(<gateway.Provider sessionKey={CHAT}><Form {...props} /></gateway.Provider>);
  if (records.length > 0) await screen.findByRole('heading');
  return gateway;
}

const now = 1_000;
const question = () => screen.getByRole('heading').textContent;
const form = () => screen.getByRole('heading').closest('section')!;
const single = (more: Record<string, unknown> = {}) => lifestyleRecord({ questions: [lifestyleRecord().questions[0]], ...more });

describe('QuestionForm', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('shows one question at a time and goes on by itself after a single pick', async () => {
    await show([lifestyleRecord()]);
    expect(question()).toBe('When will you use this most?');
    fireEvent.click(screen.getByRole('radio', { name: /Evenings/ }));
    expect(question()).toBe('What should a glance tell you?');
    expect(screen.getByText('Choose any that apply.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('radio', { name: /Evenings/ })).toBeChecked();
  });

  it('keeps the focus in the question from step to step, so that the keys go on working', async () => {
    const gateway = await show([lifestyleRecord()]);
    const form = screen.getByRole('region');
    const press = (key: string, more = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...more });
    screen.getByRole('radio', { name: /Mornings/ }).focus();
    press('2');
    await waitFor(() => expect(form).toHaveFocus());
    expect(question()).toBe('What should a glance tell you?');
    press('1');
    press('3');
    // Next rests on the last question until it has an answer
    screen.getByRole('button', { name: 'Next' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(question()).toBe('Which tuna is it?');
    expect(form).toContainElement(document.activeElement as HTMLElement);
    press('1');
    press('Enter', { ctrlKey: true });
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q-1', answers: { answers: { use_moment: ['Evenings'], glance_job: ['Weather', 'commute_time'], tuna_identity: ['Skipjack'] } } }]));
  });

  it('sends a private answer with Enter', async () => {
    const gateway = await show([lifestyleRecord({ questions: [{ questionId: 'key', question: 'What is the key?', isSecret: true, options: [] }] })]);
    const field = screen.getByLabelText('Your answer');
    fireEvent.input(field, { target: { value: 'not for anybody' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q-1', answers: { answers: { key: ['not for anybody'] } } }]));
  });

  it('switches several answers on and off, and text adds to them', async () => {
    const gateway = await show([lifestyleRecord({ questions: [lifestyleRecord().questions[1]] })]);
    const weather = screen.getByRole('checkbox', { name: /Weather/ });
    const calendar = screen.getByRole('checkbox', { name: /Calendar/ });
    fireEvent.click(weather);
    fireEvent.click(calendar);
    fireEvent.click(weather);
    expect(weather).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('Your own answer'), { target: { value: 'Tides' } });
    expect(calendar).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q-1', answers: { answers: { glance_job: ['Calendar', 'Tides'] } } }]));
  });

  it('lets typing clear the pick, and a pick clear the text', async () => {
    await show([single()]);
    const evenings = screen.getByRole('radio', { name: /Evenings/ });
    const own = screen.getByLabelText('Your own answer');
    fireEvent.click(evenings);
    fireEvent.change(own, { target: { value: 'At noon' } });
    expect(evenings).not.toBeChecked();
    fireEvent.click(evenings);
    expect(own).toHaveValue('');
    expect(evenings).toBeChecked();
  });

  it('picks with the number keys, unless somebody is typing, and goes on with Enter', async () => {
    const gateway = await show([lifestyleRecord()]);
    fireEvent.keyDown(form(), { key: '2' });
    fireEvent.keyDown(form(), { key: '1' });
    fireEvent.keyDown(form(), { key: '3' });
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
    fireEvent.keyDown(screen.getByLabelText('Your own answer'), { key: '1' });
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
    fireEvent.keyDown(form(), { key: 'Enter', ctrlKey: true });
    expect(question()).toBe('Which tuna is it?');
    fireEvent.keyDown(form(), { key: '1' });
    fireEvent.keyDown(form(), { key: 'Enter' });
    await waitFor(() => expect(gateway.sent()).toEqual([{
      id: 'q-1', answers: { answers: { use_moment: ['Evenings'], glance_job: ['Weather', 'commute_time'], tuna_identity: ['Skipjack'] } },
    }]));
  });

  it('sends with Enter on the picked option, instead of taking the pick back', async () => {
    const gateway = await show([single()]);
    const evenings = screen.getByRole('radio', { name: /Evenings/ });
    fireEvent.click(evenings);
    expect(fireEvent.keyDown(evenings, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(gateway.sent()).toHaveLength(1));
  });

  it('leads to the own answer with one more number', async () => {
    await show([single()]);
    fireEvent.keyDown(form(), { key: '3' });
    expect(screen.getByLabelText('Your own answer')).toHaveFocus();
  });

  it('hears the number keys from the whole page only when asked to, and never from another question', async () => {
    await show([single()], { everywhere: true });
    fireEvent.keyDown(document.body, { key: '2' });
    expect(screen.getByRole('radio', { name: /Evenings/ })).toBeChecked();
    const other = document.createElement('div');
    other.setAttribute('data-question', 'another');
    document.body.append(other);
    fireEvent.keyDown(other, { key: '1' });
    other.remove();
    expect(screen.getByRole('radio', { name: /Evenings/ })).toBeChecked();
  });

  it('keeps the keys to itself without that', async () => {
    await show([single()]);
    fireEvent.keyDown(document.body, { key: '2' });
    expect(screen.getByRole('radio', { name: /Evenings/ })).not.toBeChecked();
  });

  it('goes to what is still open instead of sending half an answer', async () => {
    const gateway = await show([lifestyleRecord()]);
    gateway.api().setStep('q-1', 2);
    fireEvent.click(await screen.findByRole('radio', { name: /Albacore/ }));
    expect(screen.getByText('2 still to answer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(question()).toBe('When will you use this most?');
    expect(gateway.sent()).toEqual([]);
  });

  it('shows what a typed number picks before it goes out', async () => {
    const gateway = await show([single()]);
    fireEvent.change(screen.getByLabelText('Your own answer'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(screen.getByRole('radio', { name: /Evenings/ })).toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('Your message picked an answer. Check it, then submit.');
    expect(gateway.sent()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q-1', answers: { answers: { use_moment: ['Evenings'] } } }]));
  });

  it('skips the whole request', async () => {
    const gateway = await show([lifestyleRecord()], {}, async (_method, params) => ({ id: params?.id, status: 'cancelled' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(gateway.sent()).toEqual([{ id: 'q-1', cancel: true }]));
    expect(await screen.findByText('Nothing asked')).toBeInTheDocument();
  });

  it('never takes the option the agent prefers away by its key or a press, and goes on from it', async () => {
    const preferred = { ...lifestyleRecord().questions[0], defaultAnswers: ['Mornings (Recommended)'] };
    await show([lifestyleRecord({ questions: [preferred, lifestyleRecord().questions[1]] })]);
    const first = question();
    expect(screen.getByRole('radio', { checked: true })).toHaveTextContent('Recommended.');
    fireEvent.keyDown(form(), { key: '1' });
    expect(question()).not.toBe(first);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('radio', { checked: true }));
    expect(question()).not.toBe(first);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('radio', { checked: true })).toHaveTextContent('Recommended.');
  });

  it('says which option the agent prefers, without the suffix', async () => {
    await show([single()]);
    const mornings = screen.getByRole('radio', { name: /Mornings/ });
    expect(mornings).toHaveTextContent('Recommended.');
    expect(mornings).not.toHaveTextContent('(Recommended)');
    expect(screen.getByRole('radio', { name: /Evenings/ })).not.toHaveTextContent('Recommended');
  });

  it('keeps pick and text when sending fails, and says why', async () => {
    await show([single()], {}, async () => { throw new Error('the socket closed'); });
    fireEvent.change(screen.getByLabelText('Your own answer'), { target: { value: 'At noon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The answer was not accepted: the socket closed');
    expect(screen.getByLabelText('Your own answer')).toHaveValue('At noon');
  });

  it('does nothing while it cannot send', async () => {
    const gateway = await show([single()], { disabled: true });
    expect(screen.getByRole('radio', { name: /Evenings/ })).toBeDisabled();
    fireEvent.keyDown(form(), { key: '2' });
    expect(within(form()).getByRole('button', { name: 'Submit answer' })).toBeDisabled();
    expect(gateway.sent()).toEqual([]);
  });

  it('has nothing without a question', async () => {
    await show([]);
    expect(screen.getByText('Nothing asked')).toBeInTheDocument();
  });
});

describe('a private answer', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('is masked, and stands nowhere but in what is sent', async () => {
    const secret = 'private-example-4711';
    const gateway = await show([lifestyleRecord({ questions: [{ questionId: 'code', question: 'Enter your code', isSecret: true, options: [] }] })]);
    const field = screen.getByLabelText('Your answer');
    expect(field).toHaveAttribute('type', 'password');
    fireEvent.input(field, { target: { value: secret } });
    expect(field).toHaveValue(secret);
    expect(document.documentElement.outerHTML).not.toContain(secret);
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    await screen.findByText('Nothing asked');
    expect(gateway.sent()).toEqual([{ id: 'q-1', answers: { answers: { code: [secret] } } }]);
    expect(JSON.stringify(gateway.api().state)).not.toContain(secret);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(secret);
  });
});
