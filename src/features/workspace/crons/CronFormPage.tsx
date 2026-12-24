import { useId, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { AgentKeyButton } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/Choice';
import { TextBox } from '@/components/ui/input';
import { SentenceSetting, type SentenceOption } from '@/components/ui/SentenceSetting';
import { ToolButton } from '@/components/ui/ToolButton';
import type { KnownAgent } from '@/features/sessions/useAgents';
import type { Session } from '@/types';
import { cronFormOf, type DeliveryMode, type PayloadKind } from '../cronForm';
import { PanelBar, PanelPart, PanelScroll, useChanges } from '../panel';
import { draftProblems, nameFrom, type CronDraft } from './cronDraft';
import { useSaving } from './cronDrafts';
import { channelName, limitLength, placeInForm, RECIPIENT_HINTS } from './cronWords';
import { CronWhenFields } from './CronWhenFields';
import { useFormChoices } from './useFormChoices';

const TASKS: { value: PayloadKind; label: string }[] = [{ value: 'agentTurn', label: 'A task for an agent' }, { value: 'systemEvent', label: 'A reminder' }];
const LIMITS = [30, 60, 300, 600, 1800];

interface CronFormPageProps {
  /** Which form this is: one draft each. */
  formId: string;
  draft: CronDraft;
  /** False for a cron that is switched off now. */
  on: boolean;
  onChange: (draft: CronDraft) => void;
  agents: readonly KnownAgent[];
  /** The agent that gets the cron while none was picked. */
  defaultAgent: KnownAgent | undefined;
  sessionOfAgent: (id: string) => Session | undefined;
  now: number;
  zone: string;
  serverZone: string | undefined;
  onSave: () => void;
  /** Drops what was typed. */
  onCancel: () => void;
  /** Goes back and keeps it. */
  onLeave: () => void;
}

/** A new cron, or an old one, as a few sentences whose underlined words are the controls. */
export function CronFormPage({
  formId, draft, on, onChange, agents, defaultAgent, sessionOfAgent, now, zone, serverZone, onSave, onCancel, onLeave,
}: CronFormPageProps) {
  const changes = useChanges();
  const saving = useSaving(formId);
  const task = useRef<HTMLTextAreaElement>(null);
  const taskBad = useId();
  const { opened, payloadKind } = draft;
  const known = agents.find(({ id }) => id === draft.agent) ?? (draft.agent ? { id: draft.agent, name: draft.agent, letters: draft.agent.charAt(0).toUpperCase() } : defaultAgent);
  const who = known?.name ?? 'The agent';
  const reminder = payloadKind === 'systemEvent';

  const update = (change: Partial<CronDraft>) => { if (!saving) onChange({ ...draft, ...change, notice: '' }); };

  const problems = draftProblems(draft, who, now, (id) => agents.find((agent) => agent.id === id)?.name ?? id);
  const missing = (part: 'task' | 'then') => (draft.tried ? problems.find((problem) => problem.part === part)?.text : undefined);
  // The first problem, or what the gateway said, beside the button
  const stuck = draft.notice || (draft.tried && problems[0]?.text) || '';

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (problems.length > 0) {
      onChange({ ...draft, tried: true, notice: '' });
      if (problems[0].part === 'task') task.current?.focus();
      return;
    }
    onSave();
  };

  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || (event.target as Element).closest('[data-owns-escape]')) return;
    event.preventDefault();
    onLeave();
  };

  const taskProblem = missing('task');
  return (
    <form className="contents" noValidate aria-label={opened ? 'Edit cron' : 'New cron'} onSubmit={save} onKeyDown={escape}>
      <PanelBar className="cron-form-bar">
        <ToolButton label="Cancel" word className="-ml-[0.5333rem]" onClick={onCancel} />
        <p className="type-small text-red-text" role="alert">{stuck}</p>
        <Button {...changes} type="submit" variant="main" size="row" busy={saving}>{opened ? 'Save' : 'Create cron'}</Button>
      </PanelBar>
      <PanelScroll className="crons">
        <div className="panel-title pb-[1.2rem]">
          <input
            type="text"
            className="cron-name"
            aria-label="Name"
            maxLength={200}
            autoComplete="off"
            placeholder={(opened ? cronFormOf(opened).name : nameFrom(draft.message)) || 'Name this cron'}
            value={draft.name}
            onChange={(event) => update({ name: event.target.value })}
          />
        </div>

        {payloadKind ? (
          <PanelPart name="Task">
            <Choice label="What it does" value={payloadKind} options={TASKS} onChange={(kind) => update({ payloadKind: kind })} />
            <div className="cron-give">
              <AgentPicker agents={known && !agents.some(({ id }) => id === known.id) ? [...agents, known] : agents} picked={known?.id} onPick={(id) => update({ agent: id })} />
              <p className="cron-said">{reminder ? `This goes into ${who}'s main chat:` : `${who} gets this task:`}</p>
            </div>
            <TextBox
              ref={task}
              rows={3}
              className="min-h-[6.9333rem] resize-none [field-sizing:content]"
              aria-label={reminder ? 'What the reminder says' : `What ${who} should do`}
              placeholder={reminder ? 'Standup in 10 minutes.' : `What should ${who} do?`}
              invalid={Boolean(taskProblem)}
              aria-describedby={taskProblem ? taskBad : undefined}
              value={draft.message}
              onChange={(event) => update({ message: event.target.value })}
            />
            {taskProblem && <p id={taskBad} className="cron-bad type-text text-red-text">{taskProblem}</p>}
            <KeptPlace draft={draft} who={who} problem={problems.find(({ part }) => part === 'agent')?.text} />
          </PanelPart>
        ) : opened && (
          <PanelPart name="Runs">
            <p className="cron-said">A {opened.payloadKind}, without an agent</p>
            {opened.command && <pre className="surface-code mt-[0.5333rem] max-h-[12rem] overflow-auto whitespace-pre-wrap px-[0.9333rem] pb-[0.7333rem] pt-[0.6667rem] [overflow-wrap:anywhere]">{opened.command}</pre>}
            <p className="type-small mt-[0.3333rem]">Nerve cannot change that and leaves it as it is.</p>
          </PanelPart>
        )}

        <PanelPart name="When">
          <CronWhenFields draft={draft} update={update} now={now} zone={zone} serverZone={serverZone} tried={draft.tried} on={on} />
        </PanelPart>

        {!reminder && <ThenAndWith draft={draft} update={update} who={who} session={known && sessionOfAgent(known.id)} problem={missing('then')} />}
        <div className="h-[2.6667rem]" />
      </PanelScroll>
    </form>
  );
}

/** One of the agents. The arrow keys move and pick, as in every radio group. */
function AgentPicker({ agents, picked, onPick }: { agents: readonly KnownAgent[]; picked: string | undefined; onPick: (id: string) => void }) {
  const group = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent) => {
    const at = agents.findIndex(({ id }) => id === picked);
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: agents.length - 1 }[event.key];
    if (to === undefined || agents.length === 0) return;
    event.preventDefault();
    const index = (to + agents.length) % agents.length;
    onPick(agents[index].id);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
  };
  if (agents.length === 0) return null;
  const reachable = agents.some(({ id }) => id === picked) ? picked : agents[0].id;
  return (
    <div ref={group} role="radiogroup" aria-label="Agent" onKeyDown={move}>
      {agents.map((agent) => (
        <AgentKeyButton
          key={agent.id}
          radio
          name={agent.name}
          letters={agent.letters}
          agentId={agent.id}
          picked={agent.id === picked}
          tabIndex={agent.id === reachable ? 0 : -1}
          onClick={() => onPick(agent.id)}
        />
      ))}
    </div>
  );
}

/** Where a task runs that is not a run of its own, and what another agent changes about that. */
function KeptPlace({ draft: { opened, payloadKind, agent }, who, problem }: { draft: CronDraft; who: string; problem: string | undefined }) {
  const kept = opened?.payloadKind === 'agentTurn' && payloadKind === 'agentTurn' ? opened : null;
  const moves = kept !== null && agent !== '' && agent !== cronFormOf(kept).agent;
  const words = kept && placeInForm(kept, moves ? who : undefined);
  return (
    <div aria-live="polite">
      {problem ? <p className="cron-bad type-text text-red-text">{problem}</p> : words && <p className="type-small mt-[0.5333rem]">{words}</p>}
    </div>
  );
}

interface ThenAndWithProps {
  draft: CronDraft;
  update: (change: Partial<CronDraft>) => void;
  who: string;
  session: Session | undefined;
  problem: string | undefined;
}

/** Where the result goes, and on what the agent runs. */
function ThenAndWith({ draft, update, who, session, problem }: ThenAndWithProps) {
  const badId = useId();
  const saved = cronFormOf(draft.opened);
  const { models, modelName, efforts, channels } = useFormChoices(`${who}'s usual model`, saved);
  const destinations: { value: DeliveryMode; label: string }[] = [
    { value: 'none', label: 'Keep it in Nerve' },
    { value: 'announce', label: 'Send it to a channel' },
    // Only a cron that has a web address can keep it: Nerve neither shows nor changes the address
    ...(saved.deliveryMode === 'webhook' ? [{ value: 'webhook' as const, label: 'A web address' }] : []),
  ];
  const deliver = (mode: DeliveryMode) => update({ deliveryMode: mode, ...(mode === 'announce' && !draft.channel && channels?.[0] ? { channel: channels[0] } : {}) });
  const implicit = saved.deliveryMode === 'announce' && !saved.channel;

  const effortOptions = withOwn([{ value: '', label: 'as usual' }, ...efforts(draft.model, session)], draft.thinking);
  const limit = (seconds: string): SentenceOption => ({ value: seconds, label: limitWord(seconds) });
  const limits = [...new Set([...LIMITS.map(String), ...(saved.timeout ? [saved.timeout] : []), ...(draft.timeout ? [draft.timeout] : [])])]
    .sort((a, b) => (Number(a) || Infinity) - (Number(b) || Infinity));

  let result: ReactNode;
  if (draft.deliveryMode === 'none') {
    result = <p className="cron-said">{draft.payloadKind ? 'The result stays in Nerve.' : 'The result stays in the run history.'}</p>;
  } else if (draft.deliveryMode === 'webhook') {
    result = (
      <>
        <p className="cron-said">The result goes to a web address.</p>
        <p className="type-small">Nerve cannot change the address and leaves it as it is.</p>
      </>
    );
  } else if (channels?.length === 0 && !implicit) {
    result = <p className="type-small mt-[0.8rem]">No messaging channels are set up yet. Set one up in OpenClaw first, or keep the result in Nerve.</p>;
  } else {
    const hint = RECIPIENT_HINTS[draft.channel];
    result = (
      <p className="cron-said">
        The result goes to{' '}
        <SentenceSetting
          label="Who gets it"
          typed
          value={draft.to}
          placeholder={draft.channel === 'last' || (saved.deliveryMode === 'announce' && !saved.to) ? 'the default recipient' : hint ?? 'a number or a name'}
          invalid={problem !== undefined && Boolean(draft.channel)}
          describedBy={problem ? badId : undefined}
          onChange={(to) => update({ to })}
        />{' '}
        on{' '}
        <SentenceSetting
          label="Channel"
          value={draft.channel}
          invalid={problem !== undefined && !draft.channel}
          options={[...(implicit ? [{ value: '', label: 'the default channel' }] : []), ...(channels ?? (draft.channel ? [draft.channel] : [])).map((channel) => ({ value: channel, label: channelName(channel) }))]}
          display={draft.channel || implicit ? undefined : 'a channel'}
          onChange={(channel) => update({ channel })}
        />
      </p>
    );
  }

  return (
    <>
      <PanelPart name="Then">
        <Choice label="Where the result goes" value={draft.deliveryMode} options={destinations} onChange={deliver} />
        {result}
        {problem && <p id={badId} className="cron-bad type-text text-red-text">{problem}</p>}
      </PanelPart>
      {draft.payloadKind === 'agentTurn' && (
        <PanelPart name="With">
          <p className="cron-said">
            <SentenceSetting label="Model" value={draft.model} options={models} display={draft.model ? modelName(draft.model) : `${who}'s usual model`} onChange={(model) => update({ model })} />
            , thinking{' '}
            <SentenceSetting label="Thinking" value={draft.thinking} options={effortOptions} onChange={(thinking) => update({ thinking })} />
            {draft.timeout && draft.timeout !== '0' ? ', for at most ' : ', for '}
            <SentenceSetting label="Time limit" value={draft.timeout} options={[...limits, ''].map(limit)} onChange={(timeout) => update({ timeout })} />
          </p>
        </PanelPart>
      )}
    </>
  );
}

/**
 * A time limit as the end of "for at most …" or "for …". OpenClaw stops an agent also when the cron
 * sets no limit: after an hour, or sooner by its configuration. So that is no "as long as it takes",
 * which only 0 is.
 */
function limitWord(seconds: string): string {
  if (seconds === '') return 'as long as OpenClaw allows';
  return seconds === '0' ? 'as long as it takes' : limitLength(Number(seconds));
}

/** Keeps what the cron has in the list, also when its model does not offer it. */
function withOwn(options: SentenceOption[], own: string): SentenceOption[] {
  return options.some(({ value }) => value === own) ? options : [...options, { value: own, label: own }];
}
