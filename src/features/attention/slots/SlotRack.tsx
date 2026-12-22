/**
 * SlotRack: the Switchboard's live Working Slots view.
 *
 * Shows every active working slot across the fleet grouped by agent family on Plate cards:
 * - Each slot carries a live MorphPane (thinking square, streaming pill, tool gauge) or a warm
 *   stalled pane when gone quiet, its title, live tool MetaSwap (or summary gist), kind word,
 *   elapsed duration, and inline Stop (with confirm + 6s Undo receipt) on task runs.
 * - Supports List vs Grid density, automatically stepping an agent's card to a 2-up shard grid
 *   on desktop when 4+ slots run concurrently so swarm runs stay completely visible.
 * - Collapses all idle top-level agents into one quiet footer strip.
 */

import { SlotProgress } from './SlotProgress';
import { memo, useState } from 'react';
import { LayoutGrid, List } from 'lucide-react';
import { MetaSwap, type MetaParts } from '@/components/ui/MetaSwap';
import { MorphPane } from '@/components/ui/MorphPane';
import { Pane } from '@/components/ui/Pane';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { nameHueStyle } from '@/lib/agentColors';
import { timeAgo } from '@/lib/formatting';
import { paneActivity, paneActivityLabel } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import type { GranularAgentState } from '@/types';
import { OUTLINE_BUTTON, TEXT_BUTTON } from '../actionStyles';
import { ActionButton, ActionError, StopConfirm } from '../AttentionActions';
import { runItemCommand } from '../itemCommands';
import { KeyHint } from '../KeyHint';
import { PhoneHead } from '../PhoneHead';
import { ReceiptLine } from '../Receipts';
import { useHints, useItemCommands, useTriage } from '../triage';
import type { AttentionItem, OpenTarget } from '../types';
import { useItemActions, type AttentionActionsConfig, type ItemActionsState } from '../useAttentionActions';
import {
  slotNavKey,
  type AgentSlotGroup,
  type IdleAgent,
  type WorkingSlot,
  type WorkingSlotsBoard,
} from './buildWorkingSlots';

export interface LiveSlotWork {
  status: GranularAgentState;
  tokens: number;
}

export type LiveSlotLookup = (sessionKey: string) => LiveSlotWork | null;
export type SlotDensity = 'auto' | 'list' | 'grid';

const DENSITY_KEY = 'nerve:attention:slotDensity';
/** No chat listed yet (a new gateway): the default agent is still there, and the Ask box reaches it. */
const NO_CHATS_YET = 'Your agent is ready. Ask it something to start.';

function readStoredDensity(): SlotDensity {
  try {
    const raw = localStorage.getItem(DENSITY_KEY);
    if (raw === 'list' || raw === 'grid' || raw === 'auto') return raw;
  } catch {
    // ignore blocked storage
  }
  return 'auto';
}

function writeStoredDensity(next: SlotDensity): void {
  try {
    localStorage.setItem(DENSITY_KEY, next);
  } catch {
    // ignore blocked storage
  }
}

const PLACEHOLDER_ITEM: AttentionItem = {
  key: '',
  source: 'tasks',
  sourceId: '',
  kind: 'task-running',
  section: 'progress',
  title: '',
  updatedAt: 0,
  priority: 'normal',
  freshness: 'live',
  open: null,
  detail: {},
};

function cleanToolParts(status: GranularAgentState): MetaParts {
  const meta = getStatusMeta(status);
  if (!meta.name) return meta;
  const prefix = `${meta.name}: `;
  return meta.text.startsWith(prefix)
    ? { name: meta.name, text: meta.text.slice(prefix.length) }
    : meta;
}

const SLOT_KIND_WORD: Record<WorkingSlot['kind'], string> = {
  task: 'Task',
  subagent: 'Subagent',
  cron: 'Cron',
  chat: 'Chat',
};

function elapsedLabel(ts: number | undefined, now: number): string | null {
  if (ts === undefined) return null;
  const age = timeAgo(ts, now);
  return age === 'now' ? 'just now' : age;
}

function SlotMark({
  slot,
  live,
  hue,
}: {
  slot: WorkingSlot;
  live: LiveSlotWork | null;
  hue?: string;
}) {
  if (slot.state === 'quiet') {
    return <Pane state="operator" label="Quiet" />;
  }
  if (slot.kind === 'cron' || !live) {
    return <Pane state="live" label="Running" />;
  }
  const act = paneActivity(live.status);
  return (
    <MorphPane
      key={slot.sessionKey}
      state="live"
      activity={act}
      toolSeq={live.status.toolSeq}
      tokens={live.tokens}
      hue={hue}
      label={live.status.retry?.message ?? paneActivityLabel(act, live.status.toolName)}
    />
  );
}

function SlotStopControl({
  state,
  compact,
  revealOnHover,
  hints,
}: {
  state: ItemActionsState;
  compact: boolean;
  revealOnHover: boolean;
  hints: boolean;
}) {
  if (state.actions.primary !== 'stop') return null;
  return (
    <span
      className={cn(
        'flex shrink-0 flex-col items-end gap-1',
        revealOnHover &&
          !state.confirming &&
          !hints &&
          'opacity-0 transition-opacity duration-[120ms] ease-[var(--switch-ease)] group-hover/slot:opacity-100 group-focus-within/slot:opacity-100',
      )}
    >
      {state.confirming ? (
        <StopConfirm state={state} compact={compact} />
      ) : (
        <ActionButton state={state} action="stop" variant="text" compact={compact} className="text-[0.8rem]" />
      )}
      {state.error && <ActionError message={state.error} />}
    </span>
  );
}

function SlotCell({
  slot,
  now,
  compact,
  hue,
  live,
  actions,
  onOpen,
}: {
  slot: WorkingSlot;
  now: number;
  compact: boolean;
  hue?: string;
  live: LiveSlotWork | null;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
}) {
  const triage = useTriage();
  const navKey = slotNavKey(slot);
  const hints = useHints(navKey) && !compact;
  const rawActionState = useItemActions(slot.stopItem ?? PLACEHOLDER_ITEM, slot.stopItem ? actions : undefined);
  const state: ItemActionsState = { ...rawActionState, itemKey: navKey };

  useItemCommands(navKey, (command) => {
    if (command === 'stop') return Boolean(slot.stopItem) && runItemCommand('stop', { state, open: true });
    if (command === 'open') {
      if (!slot.open) return false;
      onOpen(slot.open);
      return true;
    }
    return false;
  });

  // While a Stop waits in its undo window, render the Undo receipt in place of the slot.
  if (state.pending && triage) {
    return (
      <div data-nav-key={navKey} className="bg-plate px-2.5 py-1.5">
        <ReceiptLine
          entry={state.pending}
          compact={compact}
          onUndo={triage.undo}
          hints={hints}
          navHead
          className="min-h-0 border-0 px-0 pl-0"
        />
      </div>
    );
  }

  const age = elapsedLabel(slot.since, now);
  const quietFor = slot.quietSince !== undefined ? timeAgo(slot.quietSince, now) : null;
  const tool = slot.state === 'live' && live ? cleanToolParts(live.status) : null;
  const retry = slot.state === 'live' ? live?.status.retry : undefined;
  const sublineText = !tool ? slot.gist : undefined;
  const stale = actions.night && actions.connected === false;

  return (
    <div
      data-testid="working-slot"
      data-slot-kind={slot.kind}
      data-slot-state={slot.state}
      data-nav-key={slot.open || slot.stopItem ? navKey : undefined}
      data-nav-current={hints || undefined}
      className={cn(
        'group/slot flex min-w-0 flex-col justify-between gap-1 bg-plate px-3 py-2 transition-colors duration-[120ms] ease-[var(--switch-ease)] hover:bg-raised',
        hints && 'bg-raised outline-1 -outline-offset-1 outline-border',
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <button
          type="button"
          data-nav-head=""
          disabled={!slot.open}
          onClick={() => {
            if (slot.open) onOpen(slot.open);
          }}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[2px] text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-default',
            compact && 'min-h-[2.933rem]',
          )}
        >
          <SlotMark slot={slot} live={live} hue={hue} />
          <span className="truncate text-[0.867rem] font-medium text-foreground" title={slot.title}>
            {slot.title}
          </span>
          <KeyHint show={hints && Boolean(slot.open)} k="o" />
        </button>

        <span className="flex shrink-0 items-center gap-2">
          {slot.state === 'quiet' && quietFor ? (
            <span className="font-mono text-[0.8rem] tabular text-operator-text">
              {`quiet ${quietFor}`}
            </span>
          ) : (
            age && (
              <span className="font-mono text-[0.8rem] tabular text-live-text">
                {age}
              </span>
            )
          )}
          {slot.stopItem && (
            <SlotStopControl
              state={state}
              compact={compact}
              revealOnHover={!compact && slot.state !== 'quiet'}
              hints={hints}
            />
          )}
        </span>
      </div>

      <div className="flex min-w-0 items-baseline justify-between gap-2 pl-[1.45rem] text-[0.8rem] text-muted-foreground">
        {stale ? (
          <span className="min-w-0 truncate">Disconnected · last known activity</span>
        ) : retry ? (
          <RunRetryText retry={retry} className="min-w-0 flex-1 truncate" />
        ) : tool ? (
          <MetaSwap
            name={tool.name}
            text={tool.text}
            className="min-w-0 flex-1 truncate font-mono text-muted-foreground"
          />
        ) : sublineText ? (
          <span className="min-w-0 flex-1 truncate">{sublineText}</span>
        ) : (
          <span className="min-w-0 flex-1 truncate">
            {slot.state === 'quiet' ? 'stalled: no recent session output' : 'active'}
          </span>
        )}
        <span className="shrink-0 font-mono text-muted-foreground">{SLOT_KIND_WORD[slot.kind]}</span>
      </div>
      <SlotProgress slot={slot} />
    </div>
  );
}

function AgentGroupCard({
  group,
  now,
  compact,
  density,
  hue,
  liveOf,
  actions,
  onOpen,
  onSelectAskAgent,
}: {
  group: AgentSlotGroup;
  now: number;
  compact: boolean;
  density: SlotDensity;
  hue?: string;
  liveOf?: LiveSlotLookup;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
  onSelectAskAgent?: (agentId: string) => void;
}) {
  const useGrid =
    !compact && (density === 'grid' || (density === 'auto' && group.slots.length >= 4));

  return (
    <div
      data-testid="slot-agent-group"
      data-agent={group.agentId}
      className="plate @container flex flex-col overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-raised/35 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'truncate text-[0.867rem]',
              group.agentId ? cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground') : 'text-muted-foreground',
            )}
            style={nameHueStyle(hue)}
          >
            {group.name}
          </span>
          {/* One thing running needs no count; more than one says how many. */}
          {group.slots.length > 1 && (
            <span className="font-mono text-[0.8rem] tabular text-live-text">{`${group.slots.length} running`}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5 text-[0.8rem]">
          {group.contextPct !== null && (
            <span
              className={cn(
                'font-mono tabular',
                group.contextPct >= 95
                  ? 'text-destructive'
                  : group.contextPct >= 85
                    ? 'text-operator-text'
                    : 'text-muted-foreground',
              )}
              title={`Main chat context ${group.contextPct}%`}
            >
              {`context ${group.contextPct}%`}
            </span>
          )}
          {group.agentId && onSelectAskAgent && (
            <button
              type="button"
              onClick={() => onSelectAskAgent(group.agentId!)}
              className={cn(TEXT_BUTTON, 'text-[0.8rem]')}
            >
              Steer
            </button>
          )}
          {group.roomOpen && (
            <button
              type="button"
              onClick={() => onOpen(group.roomOpen!)}
              aria-label={group.roomOpen.type === 'task' ? `Open ${group.name}'s task` : `Open ${group.name}'s chat`}
              className={cn(TEXT_BUTTON, 'text-[0.8rem]')}
            >
              {/* A run whose agent has no chat listed opens its task instead. */}
              {group.roomOpen.type === 'task' ? 'Open task' : 'Open chat'}
            </button>
          )}
        </div>
      </div>

      <div
        className={cn(
          useGrid
            ? 'grid grid-cols-1 gap-px bg-border/55 @[28rem]:grid-cols-2'
            : 'flex flex-col divide-y divide-border/55',
        )}
      >
        {group.slots.map((slot) => (
          <SlotCell
            key={slot.key}
            slot={slot}
            now={now}
            compact={compact}
            hue={hue}
            live={slot.sessionKey ? liveOf?.(slot.sessionKey) ?? null : null}
            actions={actions}
            onOpen={onOpen}
          />
        ))}
      </div>
    </div>
  );
}

export const SlotRack = memo(function SlotRack({
  slotsBoard,
  now,
  compact,
  sessionsLoading,
  hasAgentError,
  hueFor,
  liveOf,
  actions,
  onOpen,
  onSelectAskAgent,
  canSteer,
}: {
  slotsBoard: WorkingSlotsBoard;
  now: number;
  compact: boolean;
  sessionsLoading: boolean;
  hasAgentError: boolean;
  hueFor: (agentId: string) => string;
  liveOf?: LiveSlotLookup;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
  onSelectAskAgent?: (agentId: string) => void;
  /** The agent has a room the Ask box can address; Steer shows only then. */
  canSteer?: (agentId: string) => boolean;
}) {
  const steerable = (agentId: string | undefined) => Boolean(agentId && onSelectAskAgent && canSteer?.(agentId) !== false);
  const [density, setDensity] = useState<SlotDensity>(() => readStoredDensity());

  const changeDensity = (next: SlotDensity) => {
    setDensity(next);
    writeStoredDensity(next);
  };

  const totalAgents = slotsBoard.agentCount + slotsBoard.idle.length + slotsBoard.waiting;

  const idleRosterLine = slotsBoard.idle.length > 0 && (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[0.8rem]">
      <span className="mr-1 font-mono text-[0.8rem] tabular text-muted-foreground">
        {`${slotsBoard.idle.length} idle:`}
      </span>
      {slotsBoard.idle.map((idleAgent) => (
        <IdleAgentChip
          key={idleAgent.agentId}
          agent={idleAgent}
          hue={hueFor(idleAgent.agentId)}
          compact={compact}
          steer={steerable(idleAgent.agentId) ? () => onSelectAskAgent!(idleAgent.agentId) : undefined}
          onOpen={onOpen}
        />
      ))}
    </div>
  );

  return (
    <section
      id="attention-slots"
      aria-labelledby="attention-slots-title"
      data-testid="attention-slots"
      className={cn('flex min-w-0 flex-col gap-3', !compact && 'sticky top-4 self-start')}
    >
      {compact ? (
        <>
          <h2 id="attention-slots-title" tabIndex={-1} className="sr-only">
            Working
          </h2>
          <span data-testid="attention-slots-count" className="sr-only">
            {slotsBoard.slotCount}
          </span>
        </>
      ) : (
        <div className="flex min-h-[var(--row-unit)] flex-wrap items-center justify-between gap-2 border-b border-border">
          <div className="flex items-center gap-2">
            <h2
              id="attention-slots-title"
              tabIndex={-1}
              className="m-0 text-[0.867rem] font-semibold text-foreground outline-none"
            >
              Working
            </h2>
            <span
              data-testid="attention-slots-count"
              className={cn(
                'font-mono text-[0.8rem] tabular',
                slotsBoard.slotCount > 0 ? 'text-live-text' : 'text-muted-foreground',
              )}
            >
              {slotsBoard.slotCount}
            </span>
          </div>

          {slotsBoard.slotCount > 1 && (() => {
            const autoGrid = slotsBoard.groups.some((g) => g.slots.length >= 4);
            const gridActive = density === 'grid' || (density === 'auto' && autoGrid);
            const listActive = !gridActive;
            return (
              <div className="seg-track" role="group" aria-label="Working layout">
                <button
                  type="button"
                  aria-label="Detailed list"
                  aria-pressed={listActive}
                  data-active={listActive}
                  onClick={() => changeDensity('list')}
                  title="One detailed row each"
                  className="shell-chip gap-1 px-2! text-[0.8rem]!"
                >
                  <List size={12} aria-hidden="true" />
                  <span>List</span>
                </button>
                <button
                  type="button"
                  aria-label="Compact two-column grid"
                  aria-pressed={gridActive}
                  data-active={gridActive}
                  onClick={() => changeDensity('grid')}
                  title="Two columns"
                  className="shell-chip gap-1 px-2! text-[0.8rem]!"
                >
                  <LayoutGrid size={12} aria-hidden="true" />
                  <span>Grid</span>
                </button>
              </div>
            );
          })()}
        </div>
      )}

      <div className={cn('flex flex-col gap-2.5', compact && 'px-4')}>
        {slotsBoard.groups.length === 0 ? (
          !sessionsLoading && !hasAgentError && (
            <div
              data-testid={slotsBoard.idle.length > 0 ? 'slot-idle-roster' : undefined}
              className="plate flex flex-col gap-2 px-3.5 py-3"
            >
              <span className="text-[0.867rem] text-foreground">
                {totalAgents === 0 ? NO_CHATS_YET : 'Nothing is running.'}
              </span>
              {idleRosterLine}
            </div>
          )
        ) : (
          <>
            {slotsBoard.groups.map((group) => (
              <AgentGroupCard
                key={group.key}
                group={group}
                now={now}
                compact={compact}
                density={density}
                hue={group.agentId ? hueFor(group.agentId) : undefined}
                liveOf={liveOf}
                actions={actions}
                onOpen={onOpen}
                onSelectAskAgent={steerable(group.agentId) ? onSelectAskAgent : undefined}
              />
            ))}
            {slotsBoard.idle.length > 0 && (
              <div data-testid="slot-idle-roster" className="plate px-3 py-2">
                {idleRosterLine}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
});

/**
 * An idle agent in the strip under the slots: a click or Enter points the Ask box at it, and `o`
 * (or a double-click) opens its room, so the room is a key away on a page without the agents column.
 */
function IdleAgentChip({
  agent,
  hue,
  compact,
  steer,
  onOpen,
}: {
  agent: IdleAgent;
  hue?: string;
  compact: boolean;
  steer?: () => void;
  onOpen: (target: OpenTarget) => void;
}) {
  const navKey = `idle:${agent.agentId}`;
  const hints = useHints(navKey) && !compact;
  useItemCommands(navKey, (command) => {
    if (command !== 'open') return false;
    onOpen(agent.open);
    return true;
  });
  return (
    <button
      type="button"
      data-nav-key={navKey}
      data-nav-head=""
      onClick={() => (steer ? steer() : onOpen(agent.open))}
      onDoubleClick={() => onOpen(agent.open)}
      title={steer ? `Steer ${agent.name} (o or double-click opens the chat)` : `Open ${agent.name}'s chat`}
      className={cn(
        'inline-flex cursor-pointer items-center gap-1.5 rounded-[3px] px-1.5 py-0.5 transition-colors duration-[120ms] ease-[var(--switch-ease)] hover:bg-raised focus-visible:outline-2 focus-visible:outline-ring',
        compact && 'min-h-[2.933rem] px-2',
      )}
    >
      <Pane state="off" size="sm" hue={hue} label="Idle" />
      <span className={cn('font-display text-[0.8rem] font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>
        {agent.name}
      </span>
      <KeyHint show={hints} k="o" />
    </button>
  );
}

/** A slot's Stop and its open command, shared by the phone's lead slot and its run lines. */
function useSlotControl(slot: WorkingSlot, actions: AttentionActionsConfig, onOpen: (target: OpenTarget) => void) {
  const triage = useTriage();
  const navKey = slotNavKey(slot);
  const rawActionState = useItemActions(slot.stopItem ?? PLACEHOLDER_ITEM, slot.stopItem ? actions : undefined);
  const state: ItemActionsState = { ...rawActionState, itemKey: navKey };
  useItemCommands(navKey, (command) => {
    if (command === 'stop') return Boolean(slot.stopItem) && runItemCommand('stop', { state, open: true });
    if (command === 'open') {
      if (!slot.open) return false;
      onOpen(slot.open);
      return true;
    }
    return false;
  });
  const receipt = state.pending && triage && (
    <ReceiptLine entry={state.pending} compact onUndo={triage.undo} navHead className="min-h-0 border-0 px-0 pl-0" />
  );
  return { navKey, state, receipt };
}

const SLOT_WHERE: Record<WorkingSlot['kind'], string | null> = {
  task: 'task',
  subagent: 'subagent',
  cron: 'cron',
  chat: null,
};

function SlotSince({ slot, now }: { slot: WorkingSlot; now: number }) {
  const quietFor = slot.quietSince !== undefined ? timeAgo(slot.quietSince, now) : null;
  if (slot.state === 'quiet' && quietFor) {
    return <span className="shrink-0 font-mono text-[0.8rem] tabular text-operator-text">{`quiet ${quietFor}`}</span>;
  }
  const age = elapsedLabel(slot.since, now);
  return age ? <span className="shrink-0 font-mono text-[0.8rem] tabular text-live-text">{age}</span> : null;
}

/** The slot an agent's card leads with: who and where, what it works on, its thread, its tool. */
function PhoneSlotLead({
  slot,
  name,
  named,
  now,
  hue,
  live,
  actions,
  onOpen,
}: {
  slot: WorkingSlot;
  name: string;
  named: boolean;
  now: number;
  hue?: string;
  live: LiveSlotWork | null;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
}) {
  const { navKey, state, receipt } = useSlotControl(slot, actions, onOpen);
  if (receipt) return <div data-nav-key={navKey} className="py-1.5">{receipt}</div>;
  const tool = slot.state === 'live' && live ? cleanToolParts(live.status) : null;
  const where = SLOT_WHERE[slot.kind];
  const gist = slot.state === 'quiet' ? 'Gone quiet: no new output from its session.' : slot.gist;
  return (
    <div
      data-testid="working-slot"
      data-slot-kind={slot.kind}
      data-slot-state={slot.state}
      data-nav-key={slot.open || slot.stopItem ? navKey : undefined}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <div className="flex min-w-0 items-start gap-2">
        <button
          type="button"
          data-nav-head=""
          disabled={!slot.open}
          onClick={() => {
            if (slot.open) onOpen(slot.open);
          }}
          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-[2px] py-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-default"
        >
          <span className="flex min-w-0 items-center gap-2 text-[0.8rem] text-muted-foreground">
            <SlotMark slot={slot} live={live} hue={hue} />
            <span
              className={cn('shrink-0 text-[0.867rem]', named ? cn('font-display font-semibold', hue ? 'name-hued' : 'text-foreground') : 'text-muted-foreground')}
              style={nameHueStyle(hue)}
            >
              {name}
            </span>
            {where && <span className="min-w-0 truncate">{where}</span>}
            <span className="flex-1" />
            <SlotSince slot={slot} now={now} />
          </span>
          <span className="line-clamp-2 text-[1rem] font-medium leading-snug text-foreground" title={slot.title}>
            {slot.title}
          </span>
          {gist && <span className="line-clamp-2 text-[0.867rem] leading-snug text-muted-foreground">{gist}</span>}
        </button>
        {slot.stopItem && (
          <span className="pt-1">
            <SlotStopControl state={state} compact revealOnHover={false} hints={false} />
          </span>
        )}
      </div>
      <SlotProgress slot={slot} />
      {tool && (
        <div className="flex min-w-0 items-center gap-2">
          {live?.status.retry
            ? <RunRetryText retry={live.status.retry} className="min-w-0 flex-1 text-[0.8rem] text-foreground" />
            : <MetaSwap name={tool.name} text={tool.text} className="min-w-0 flex-1 truncate font-mono text-[0.8rem] text-foreground" />}
        </div>
      )}
    </div>
  );
}

/** Another of the agent's slots, as one line under its card's lead: a subagent, a cron, a chat. */
function PhoneSlotRun({
  slot,
  now,
  hue,
  live,
  actions,
  onOpen,
}: {
  slot: WorkingSlot;
  now: number;
  hue?: string;
  live: LiveSlotWork | null;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
}) {
  const { navKey, state, receipt } = useSlotControl(slot, actions, onOpen);
  if (receipt) return <div data-nav-key={navKey} className="border-t border-border/60 py-1">{receipt}</div>;
  const where = SLOT_WHERE[slot.kind];
  return (
    <div
      data-testid="working-slot"
      data-slot-kind={slot.kind}
      data-slot-state={slot.state}
      data-nav-key={slot.open || slot.stopItem ? navKey : undefined}
      className="flex min-w-0 flex-wrap items-center gap-2 border-t border-border/60"
    >
      <button
        type="button"
        data-nav-head=""
        disabled={!slot.open}
        onClick={() => {
          if (slot.open) onOpen(slot.open);
        }}
        className="flex min-h-[2.933rem] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[2px] text-left text-[0.867rem] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-default"
      >
        <SlotMark slot={slot} live={live} hue={hue} />
        <span className="min-w-0 flex-1 truncate text-foreground" title={slot.title}>{slot.title}</span>
        {where && <span className="shrink-0 text-[0.8rem] text-muted-foreground">{where}</span>}
        <SlotSince slot={slot} now={now} />
      </button>
      {slot.stopItem && <SlotStopControl state={state} compact revealOnHover={false} hints={false} />}
      {slot.progress && <div className="basis-full empty:hidden"><SlotProgress slot={slot} /></div>}
    </div>
  );
}

/**
 * In motion, on phones: one card per agent at work, its newest or stalled slot in the lead (who,
 * where and for how long; what it works on in the serif; the gist of its thread; the tool running
 * now on a live gauge), its other slots as lines under it. Free agents follow as one card, each
 * with Give work, which points the board's box at that agent.
 */
export const PhoneMotion = memo(function PhoneMotion({
  slotsBoard,
  now,
  sessionsLoading,
  hasAgentError,
  hueFor,
  liveOf,
  actions,
  onOpen,
  showFree,
  lastActiveOf,
  onGiveWork,
}: {
  slotsBoard: WorkingSlotsBoard;
  now: number;
  sessionsLoading: boolean;
  hasAgentError: boolean;
  hueFor: (agentId: string) => string;
  liveOf?: LiveSlotLookup;
  actions: AttentionActionsConfig;
  onOpen: (target: OpenTarget) => void;
  /** Free agents get their own card; off where the all-clear card already offers them work. */
  showFree: boolean;
  lastActiveOf: (agent: IdleAgent) => string;
  onGiveWork: (agentId: string) => void;
}) {
  const { groups, idle } = slotsBoard;
  const noAgents = groups.length === 0 && idle.length === 0 && slotsBoard.waiting === 0 && !sessionsLoading && !hasAgentError;
  return (
    <>
      <section
        id="attention-slots"
        aria-labelledby="attention-slots-title"
        data-testid="attention-slots"
        className="flex min-w-0 scroll-mt-4 flex-col gap-2"
      >
        {groups.length > 0 ? (
          <PhoneHead
            id="attention-slots-title"
            title="Working"
            count={slotsBoard.slotCount}
            tone="live"
            countTestId="attention-slots-count"
          />
        ) : (
          <h2 id="attention-slots-title" tabIndex={-1} className="sr-only">
            Working
          </h2>
        )}
        {noAgents && <p className="m-0 px-4 text-[0.867rem] text-muted-foreground">{NO_CHATS_YET}</p>}
        {groups.length > 0 && (
          <div className="flex flex-col gap-2 px-4">
            {groups.map((group) => {
              const hue = group.agentId ? hueFor(group.agentId) : undefined;
              const [lead, ...runs] = group.slots;
              const liveFor = (slot: WorkingSlot) => (slot.sessionKey ? liveOf?.(slot.sessionKey) ?? null : null);
              return (
                <article
                  key={group.key}
                  data-testid="slot-agent-group"
                  data-agent={group.agentId}
                  aria-label={`${group.name}: ${lead.title}`}
                  className="attention-card flex min-w-0 flex-col gap-0.5 px-3 pb-2.5 pt-1"
                >
                  <PhoneSlotLead
                    slot={lead}
                    name={group.name}
                    named={Boolean(group.agentId)}
                    now={now}
                    hue={hue}
                    live={liveFor(lead)}
                    actions={actions}
                    onOpen={onOpen}
                  />
                  {runs.length > 0 && (
                    <div className="mt-1.5 flex flex-col">
                      {runs.map((slot) => (
                        <PhoneSlotRun
                          key={slot.key}
                          slot={slot}
                          now={now}
                          hue={hue}
                          live={liveFor(slot)}
                          actions={actions}
                          onOpen={onOpen}
                        />
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {showFree && idle.length > 0 && (
        <section aria-labelledby="attention-free-title" data-testid="slot-idle-roster" className="flex min-w-0 flex-col gap-2">
          <PhoneHead id="attention-free-title" title="Idle" count={idle.length} />
          <div className="attention-card mx-4 flex flex-col px-3">
            {idle.map((agent, index) => {
              const hue = hueFor(agent.agentId);
              return (
                <div
                  key={agent.agentId}
                  className={cn('flex min-w-0 items-center gap-2.5 py-2', index > 0 && 'border-t border-border/60')}
                >
                  <Pane state="off" hue={hue} label="Idle" className="shrink-0" />
                  <button
                    type="button"
                    onClick={() => onOpen(agent.open)}
                    className="flex min-h-[2.933rem] min-w-0 flex-1 cursor-pointer flex-col justify-center text-left"
                  >
                    <span className={cn('font-display text-[1rem] font-semibold', hue ? 'name-hued' : 'text-foreground')} style={nameHueStyle(hue)}>
                      {agent.name}
                    </span>
                    <span className="truncate text-[0.8rem] text-muted-foreground">{lastActiveOf(agent)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Give ${agent.name} work`}
                    onClick={() => onGiveWork(agent.agentId)}
                    className={cn(OUTLINE_BUTTON, 'min-h-[44px] shrink-0')}
                  >
                    Give work
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
});
