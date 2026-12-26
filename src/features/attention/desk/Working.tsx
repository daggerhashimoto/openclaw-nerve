import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Step, StepLine, Steps } from '@/components/ui/Steps';
import { WordButton } from '@/components/ui/WordButton';
import { useGateway } from '@/contexts/GatewayContext';
import { RunTime } from '@/features/chat/components/RunClock';
import type { ProgressCard } from '@/features/progress/cardModel';
import { ProgressReadError } from '@/features/progress/ProgressReadError';
import { useProgressCard } from '@/features/progress/useProgressCard';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { paneActivity } from '@/lib/paneState';
import { durationInWords } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import type { GranularAgentState } from '@/types';
import { runItemCommand } from '../itemCommands';
import { KeyHint } from '../KeyHint';
import { slotNavKey, type IdleAgent, type WorkingSlot, type WorkingSlotsBoard } from '../slots/buildWorkingSlots';
import { useHints, useItemCommands } from '../triage';
import { createCommittedCell } from '../useStableOrder';
import type { AttentionItem } from '../types';
import { useItemActions, type ItemActionsState } from '../useAttentionActions';
import { useDeskEnv } from './deskEnv';
import { holdRows, useHeldHeights, type HeldRow } from './heldRows';
import { ActionButton, ActionError, StopConfirm } from './ItemButtons';
import { LineRow, RowKey } from './RowFrame';
import { contextWords, doingWords, placeInPlan, runsOf, stepsOfPlan, whoWords, type DeskRun } from './runWords';
import { SaidRow } from './SaidRow';
import { ShowChat } from './ShowChat';

/** Runs in sight before "4 more". */
const SHOWN = 6;
/** A plan of more steps than this is told in words when it lies in a row. */
const LYING = 8;
/** No chat is listed yet (a new gateway): the default agent is there all the same, and the box reaches it. */
const NO_CHATS_YET = 'Your agent is ready. Ask it something to start.';

const noSubscribe = () => () => {};

const NO_TASK: AttentionItem = {
  key: '', source: 'tasks', sourceId: '', kind: 'task-running', section: 'progress', title: '', updatedAt: 0,
  priority: 'normal', freshness: 'live', open: null, detail: {},
};

interface Plan {
  card: ProgressCard | null;
  stale: boolean;
  reload: () => void;
}

const NO_PLAN: Plan = { card: null, stale: false, reload: () => {} };

/** Reads the plan of a run, when the gateway has plans. A new session under the same key starts over. */
function RunPlan({ slot, children }: { slot: WorkingSlot; children: (plan: Plan) => ReactNode }) {
  const { nativeAttention } = useGateway();
  const { progress, sessionKey } = slot;
  if (!progress || !sessionKey) return children(NO_PLAN);
  const agentId = nativeAttention?.progressAgentScope ? slot.agentId : undefined;
  return (
    <ReadPlan key={JSON.stringify([progress.epoch, sessionKey, progress.sessionId, slot.agentId, agentId])} sessionKey={sessionKey} agentId={agentId} refresh={progress.refresh}>
      {children}
    </ReadPlan>
  );
}

function ReadPlan({ sessionKey, agentId, refresh, children }: { sessionKey: string; agentId?: string; refresh: number; children: (plan: Plan) => ReactNode }) {
  const { card, stale, reload } = useProgressCard(sessionKey, { agentId, refresh });
  return children({ card, stale, reload });
}

interface RunProps {
  run: DeskRun;
  open: boolean;
  onToggle: (key: string) => void;
  now: number;
  status?: GranularAgentState;
  onSteer?: (agentId: string) => void;
}

function RunClockText({ slot, now }: { slot: WorkingSlot; now: number }) {
  if (slot.state === 'quiet' && slot.quietSince !== undefined) {
    return <span className="type-small text-operator-text whitespace-nowrap">quiet for {durationInWords(now - slot.quietSince)}</span>;
  }
  return slot.since === undefined ? null : <span className="type-mono text-live-text"><RunTime startedAt={slot.since} /></span>;
}

const RunArticle = memo(function RunArticle({ run, open, onToggle, now, status, onSteer }: RunProps) {
  const { actions, onOpen, showChat, person, compact } = useDeskEnv();
  const { slot, group } = run;
  const navKey = slotNavKey(slot);
  const hints = useHints(navKey);
  const own = useItemActions(slot.stopItem ?? NO_TASK, slot.stopItem ? actions : undefined);
  const state: ItemActionsState = { ...own, itemKey: navKey };
  const agent = person(slot.agentId) ?? { id: slot.agentId, name: group.name, letters: group.name.slice(0, 1) };
  const quiet = slot.state === 'quiet';
  const context = contextWords(run);
  const title = slot.kind === 'chat' ? group.name : slot.title;

  useItemCommands(navKey, (command) => {
    if (command === 'stop') return Boolean(slot.stopItem) && runItemCommand('stop', { state, open: true });
    if (command === 'toggle') onToggle(run.key);
    else if (command === 'open' && slot.open) onOpen(slot.open);
    else if (command === 'chat' && slot.sessionKey) showChat(slot.sessionKey);
    else return false;
    return true;
  });

  if (state.pending) return <div data-nav-key={navKey}><SaidRow entry={state.pending} navHead /></div>;

  // While the line is down nobody knows what it does: what was known would go on looking alive
  const lost = actions.connected === false;
  const retry = !lost && status?.retry;
  const liveStatus = lost || quiet || retry ? undefined : status;
  const doing = doingWords(liveStatus);
  // A terminal frame can still carry the previous tool's name.
  const active = liveStatus && liveStatus.status !== 'IDLE' && liveStatus.status !== 'DONE' && paneActivity(liveStatus);
  const words = doing ?? (quiet ? 'No new output from its session.' : slot.gist);
  const openWord = slot.open && slot.open.type !== 'session' && (
    <WordButton onClick={() => onOpen(slot.open!)}>{slot.open.type === 'cron' ? 'Open cron' : 'Open task'}<KeyHint show={hints} k="o" /></WordButton>
  );
  return (
    <article
      data-testid="working-slot"
      data-slot-kind={slot.kind}
      data-slot-state={slot.state}
      data-agent={slot.agentId}
      data-nav-key={navKey}
      data-nav-current={hints || undefined}
      data-open={open || undefined}
      data-stands={`run ${run.key} ${open ? 'open' : 'row'}${state.confirming ? ' stops' : ''}`}
      aria-label={`${group.name}: ${slot.title}`}
      className="desk-run"
    >
      <button type="button" data-nav-head="" aria-expanded={open} className="desk-run-head" onClick={() => onToggle(run.key)}>
        <RowKey person={agent} state={lost ? 'off' : quiet ? 'operator' : 'live'} />
        <span className="desk-run-words">
          <span className="type-title desk-run-title" title={title}>{title}</span>
          <span className="type-small" title={context}>{whoWords(run)}{context && <span className="sr-only">, {context.toLowerCase()}</span>}</span>
        </span>
        {!lost && <span className="desk-run-clock"><RunClockText slot={slot} now={now} /></span>}
      </button>
      <RunPlan slot={slot}>
        {({ card, stale, reload }) => {
          const steps = card ? stepsOfPlan(card, quiet || lost) : [];
          const said = retry ? <RunRetryText retry={retry} className="type-small text-operator-text" /> : words && (
            <span className={cn('desk-run-doing', doing ? 'type-mono' : 'type-small')} data-testid="run-doing">
              <span className={open ? undefined : 'truncate'}>{words}</span>
              {active && <span className="desk-run-dots" aria-hidden="true"><span /><span /><span /></span>}
            </span>
          );
          if (!open) {
            return (steps.length > 0 || said) && (
              <div className="desk-run-line">
                {steps.length > LYING && <span className="type-small whitespace-nowrap">{steps.filter(({ state: done }) => done === 'done').length} of {steps.length}</span>}
                {steps.length > 0 && steps.length <= LYING && <StepLine steps={steps.map(({ state: step }) => step)} label={placeInPlan(steps)} />}
                {said}
              </div>
            );
          }
          const current = steps.findIndex(({ state: step }) => step === 'now' || step === 'stopped');
          return (
            <div className="desk-run-body">
              {!card && stale && <ProgressReadError reload={reload} />}
              {steps.length > 0 && (
                <Steps gap={32} indent={17} label={`The plan of ${group.name}`}>
                  {steps.map(({ text, state: step }, i) => (
                    <Step key={`${i} ${text}`} state={step} below={i === current && said ? <div>{said}</div> : undefined}>{text}</Step>
                  ))}
                </Steps>
              )}
              {(steps.length === 0 || current < 0) && said && <p>{said}</p>}
              {stale && card && <p className="type-small">This plan may be out of date. <WordButton onClick={reload}>Read it again</WordButton></p>}
              {state.confirming ? <StopConfirm state={state} /> : (
                <div className="desk-buttons">
                  {slot.agentId && onSteer && <Button size="row" onClick={() => onSteer(slot.agentId!)}>Steer</Button>}
                  {state.actions.primary === 'stop' && <ActionButton state={state} action="stop" row />}
                  <span className={compact ? 'desk-buttons' : 'desk-quiet'}>
                    {openWord}
                    {compact ? <ShowChat sessionKey={slot.sessionKey} size="row" /> : slot.sessionKey && (
                      <WordButton data-stands="" data-show-chat={slot.sessionKey} aria-label="Show the chat" onClick={() => showChat(slot.sessionKey!)}>Show<KeyHint show={hints} k="v" /></WordButton>
                    )}
                  </span>
                </div>
              )}
              {state.error && <ActionError message={state.error} />}
            </div>
          );
        }}
      </RunPlan>
      {!open && state.confirming && <div className="desk-run-body"><StopConfirm state={state} /></div>}
      {!open && state.error && <div className="desk-run-body"><ActionError message={state.error} /></div>}
    </article>
  );
});

interface IdleNameProps {
  agent: IdleAgent;
  onSteer?: (agentId: string) => void;
}

/** An agent at rest: a press gives it the box, `o` or a double press opens its chat. */
function IdleName({ agent, onSteer }: IdleNameProps) {
  const { onOpen } = useDeskEnv();
  const navKey = `idle:${agent.agentId}`;
  const hints = useHints(navKey);
  const steer = () => (onSteer ? onSteer(agent.agentId) : onOpen(agent.open));
  useItemCommands(navKey, (command) => {
    if (command !== 'open') return false;
    onOpen(agent.open);
    return true;
  });
  return (
    <WordButton
      data-nav-key={navKey}
      data-nav-head=""
      title={onSteer ? `Give ${agent.name} work. A double press opens its chat.` : `Open the chat of ${agent.name}`}
      onClick={steer}
      onDoubleClick={() => onOpen(agent.open)}
    >
      {agent.name}
      <KeyHint show={hints} k="o" />
    </WordButton>
  );
}

function IdleRow({ agent, onSteer, words }: IdleNameProps & { words: string }) {
  const { person, showChat } = useDeskEnv();
  return (
    <div className="desk-item">
      <div className="desk-row">
        <button type="button" className="desk-row-head" onClick={() => agent.open.type === 'session' && showChat(agent.open.key)}>
          <RowKey person={person(agent.agentId) ?? { id: agent.agentId, name: agent.name, letters: agent.name.slice(0, 1) }} state="off" />
          <span className="desk-row-words"><span className="type-card">{agent.name}</span><span className="type-small">{words}</span></span>
        </button>
        {onSteer && (
          <span className="desk-row-main"><Button size="row" aria-label={`Give ${agent.name} work`} onClick={() => onSteer(agent.agentId)}>Give work</Button></span>
        )}
      </div>
    </div>
  );
}

export interface WorkingProps {
  board: WorkingSlotsBoard;
  now: number;
  /** The pointer is over the column: don't open a different run automatically. */
  held: boolean;
  /** Keep surviving runs in order while the pointer or focus is in the column. */
  still: boolean;
  /** Changes when the list may take a new order. */
  fresh: unknown;
  /** The agents are still being read, or could not be: nothing is said about who runs. */
  unknown: boolean;
  statusOf: (sessionKey: string) => GranularAgentState | undefined;
  onSteer: (agentId: string) => void;
  canSteer: (agentId: string) => boolean;
  /** Says when an agent was last at work, for the phone's list of those at rest. */
  lastActive?: (agent: IdleAgent) => string;
}

/** The work under way: every run under a rule, the first one open, and who is at rest at the end. */
export const Working = memo(function Working({ board, now, held, still, fresh, unknown, statusOf, onSteer, canSteer, lastActive }: WorkingProps) {
  const { compact, person, actions: { deferred, connected } } = useDeskEnv();
  useSyncExternalStore(deferred?.subscribe ?? noSubscribe, () => deferred?.version() ?? 0);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [all, setAll] = useState(false);
  const runs = useMemo(() => runsOf(board), [board]);
  // Only a press in flight needs the old target positions. A mouse parked over the
  // column must not keep ended runs (or their expanded heights) on the board.
  const [pressing, setPressing] = useState(false);
  useLayoutEffect(() => {
    if (!pressing) return;
    const release = () => setPressing(false);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', release);
    };
  }, [pressing]);
  const list = useRef<HTMLDivElement>(null);
  const heightOf = useHeldHeights(list, pressing);
  const [openCell] = useState(() => createCommittedCell<{ fresh: unknown; key?: string; rows: HeldRow<DeskRun>[] }>({ fresh, rows: [] }));
  const last = openCell.read();
  const keepOrder = (still || pressing) && last.fresh === fresh;
  const ordered = holdRows(keepOrder ? last.rows : [], runs, true);
  const rows = pressing || ordered.length === runs.length ? ordered : ordered.filter(({ gone }) => !gone);
  const before = last.fresh === fresh ? last.key : undefined;
  const byItself = picked === undefined || (picked !== null && !runs.some(({ key }) => key === picked));
  const open = !byItself ? picked : (held || pressing) && before !== undefined ? before : rows[0]?.key;
  useLayoutEffect(() => { openCell.commit({ fresh, key: open ?? undefined, rows }); });
  const toggle = useCallback((key: string) => setPicked(openCell.read().key === key ? null : key), [openCell]);
  const shown = all || rows.length <= SHOWN + 1 ? rows : rows.slice(0, SHOWN);
  const steerFor = (agentId: string | undefined) => (agentId && canSteer(agentId) ? onSteer : undefined);
  const empty = board.slotCount === 0 && !unknown;
  const nobody = board.idle.length === 0 && board.waiting === 0;
  return (
    <section id="attention-slots" aria-labelledby="attention-slots-title" data-testid="attention-slots" className="desk-working" onPointerDownCapture={() => setPressing(true)}>
      <div className="desk-column-title">
        <h2 id="attention-slots-title" tabIndex={-1} className="type-card">Working</h2>
        {connected === false && board.slotCount > 0 && <span className="type-small" role="status">Not connected. Showing last known work.</span>}
      </div>
      <span data-testid="attention-slots-count" className="sr-only">{board.slotCount}</span>
      <div ref={list}>
        {shown.map(({ key, row, gone }) => {
          const stop = row.slot.stopItem?.key;
          const line = pressing && (gone || Boolean(stop && deferred?.pendingOf(stop)));
          const stopped = gone && stop !== undefined && deferred?.sentOf(stop)?.action === 'stop';
          return (
            <div key={key} data-held-key={key} data-line={line || undefined} className="desk-slot" style={line ? { minHeight: heightOf(key) } : undefined}>
              {gone
                ? <LineRow mark={<RowKey person={person(row.slot.agentId)} name={row.group.name} state="off" />} said={{ strong: row.group.name, rest: stopped ? 'Stopped.' : 'Ended.' }} />
                : <RunArticle run={row} open={key === open} onToggle={toggle} now={now} status={row.slot.sessionKey ? statusOf(row.slot.sessionKey) : undefined} onSteer={steerFor(row.slot.agentId)} />}
            </div>
          );
        })}
      </div>
      {rows.length > shown.length && <p className="desk-run-more"><WordButton onClick={() => setAll(true)}>{rows.length - shown.length} more</WordButton></p>}
      {all && rows.length > SHOWN + 1 && <p className="desk-run-more"><WordButton onClick={() => setAll(false)}>Show fewer</WordButton></p>}
      {empty && <p className="desk-run-none">{nobody ? NO_CHATS_YET : 'Nothing is running.'}</p>}
      {board.idle.length > 0 && (compact ? (
        <div data-testid="slot-idle-roster" className="desk-idle-list">
          <h3 className="type-card desk-column-title">Idle</h3>
          {board.idle.map((agent) => <IdleRow key={agent.agentId} agent={agent} words={lastActive?.(agent) ?? 'Idle'} onSteer={steerFor(agent.agentId)} />)}
        </div>
      ) : (
        <p data-testid="slot-idle-roster" className="desk-idle type-small">
          {'Idle: '}
          {board.idle.map((agent, i) => <span key={agent.agentId}>{i > 0 && ', '}<IdleName agent={agent} onSteer={steerFor(agent.agentId)} /></span>)}
        </p>
      ))}
    </section>
  );
});

/** Working while a chat stands in its place: one bar with who works and for how long. A press closes the chat. */
export function WorkingBar({ board, onClose }: { board: WorkingSlotsBoard; onClose: () => void }) {
  const { person } = useDeskEnv();
  const runs = runsOf(board);
  return (
    <button type="button" className="desk-working-bar" aria-label={`Working, ${runs.length}. Close the chat`} onClick={onClose}>
      <span className="type-card">Working</span>
      {runs.length === 0 && <span className="type-small">Nothing is running.</span>}
      {runs.slice(0, SHOWN).map(({ key, slot, group }) => (
        <span key={key} className="desk-working-one">
          <AgentKey size={22} decorative name={group.name} letters={person(slot.agentId)?.letters} agentId={slot.agentId} state={slot.state === 'quiet' ? 'operator' : 'live'} />
          <span className="type-mono">{group.name}{slot.since !== undefined && slot.state !== 'quiet' && <> <RunTime startedAt={slot.since} /></>}</span>
        </span>
      ))}
      {runs.length > SHOWN && <span className="type-mono">{runs.length - SHOWN} more</span>}
      <ChevronDown aria-hidden="true" className="desk-working-fold" />
    </button>
  );
}
