import { useLayoutEffect, useRef, useState } from 'react';
import { DndContext, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { Ellipsis } from 'lucide-react';
import { AgentKey, AgentKeyButton, KeyWordButton } from '@/components/ui/AgentKey';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { useAgentOrder } from './agentOrder';
import { keysThatFit } from './keysThatFit';

export interface BarAgent {
  id: string;
  name: string;
  /** From useAgents(): over every agent there is, so an agent keeps its letters everywhere. */
  letters: string;
}

function MovableKey({ agent, picked, onPick, shift }: {
  agent: BarAgent;
  picked: boolean;
  onPick: (id: string) => void;
  shift: (step: number) => void;
}) {
  const { setNodeRef, listeners, transform } = useDraggable({ id: agent.id });
  const { setNodeRef: drop, isOver } = useDroppable({ id: agent.id });
  return (
    <span ref={drop} className="flex">
      <span
        ref={setNodeRef}
        className="relative flex"
        style={transform ? { transform: `translateX(${transform.x}px)`, zIndex: 1 } : undefined}
      >
        <AgentKeyButton
          {...listeners}
          name={agent.name}
          letters={agent.letters}
          agentId={agent.id}
          picked={picked}
          title={`${agent.name} · Drag or use Alt + Left/Right to move`}
          aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
          className={isOver && !transform ? 'touch-none ring-2 ring-ring' : 'touch-none'}
          onDragStart={event => event.preventDefault()}
          onClick={() => onPick(agent.id)}
          onKeyDown={event => {
            if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
            event.preventDefault();
            event.stopPropagation();
            shift(event.key === 'ArrowLeft' ? -1 : 1);
          }}
        />
      </span>
    </span>
  );
}

interface AgentKeysProps {
  /** Only the agents with something in the list. */
  agents: readonly BarAgent[];
  /** The agent whose things show, or null for all of them. */
  picked: string | null;
  onPick: (id: string | null) => void;
  /** Starts with All, as Crons and Tasks do. Memory and Config always show one agent. */
  all?: boolean;
  /** What the keys choose, for screen readers: "Whose crons to show". */
  label: string;
}

/**
 * The agents in a panel's bar, one key each. They never wrap: what does not fit is in a menu behind
 * the last key, and that key is the picked agent's when it is one of those.
 */
export function AgentKeys({ agents, picked, onPick, all = false, label }: AgentKeysProps) {
  const group = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(Infinity);

  useLayoutEffect(() => {
    const element = group.current;
    const bar = element?.parentElement;
    if (!element || !bar) return;
    const measure = () => {
      const unit = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 15;
      const style = getComputedStyle(bar);
      const inner = bar.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      if (!(inner > 0) || !(unit > 0)) return;
      const gap = Number.parseFloat(style.columnGap) || 0;
      let taken = 0;
      for (const sibling of Array.from(bar.children)) {
        if (sibling === element || !(sibling instanceof HTMLElement)) continue;
        // A search gives way down to a width it can still be used at, and has its own line in a narrow bar
        if (sibling.classList.contains('panel-search')) {
          if (style.flexWrap !== 'wrap') taken += SEARCH_LEAST * unit + gap;
        } else taken += sibling.offsetWidth + gap;
      }
      setRoom(Math.max(0, Math.floor((inner - taken) / unit)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    for (const sibling of Array.from(bar.children)) if (sibling !== element) observer.observe(sibling);
    return () => observer.disconnect();
  }, []);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [dragging, setDragging] = useState(false);
  const [arranging, setArranging] = useState(false);
  const { ordered, move, manual, reset } = useAgentOrder(agents, dragging);
  const shown = Math.min(ordered.length, keysThatFit(ordered.length + Number(manual), room, all));
  const keys = ordered.slice(0, shown);
  const rest = ordered.slice(shown);
  const hidden = rest.find((agent) => agent.id === picked);

  return (
    <div ref={group} role="group" aria-label={label} className="panel-keys">
      {all && <KeyWordButton picked={picked === null} aria-label="All agents" onClick={() => onPick(null)}>All</KeyWordButton>}
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragStart={() => setDragging(true)}
        onDragCancel={() => setDragging(false)}
        onDragEnd={({ active, over }) => {
          setDragging(false);
          if (over) move(String(active.id), String(over.id));
        }}
      >
        {keys.map((agent, index) => (
          <MovableKey
            key={agent.id} agent={agent} picked={picked === agent.id} onPick={onPick}
            shift={step => {
              const target = keys[index + step];
              if (target) move(agent.id, target.id);
            }}
          />
        ))}
      </DndContext>
      {(rest.length > 0 || manual) && (
        <Menu onOpenChange={open => { if (!open) setArranging(false); }}>
          <MenuTrigger>
            {hidden
              ? <AgentKeyButton name={hidden.name} letters={hidden.letters} agentId={hidden.id} picked aria-label={`${hidden.name}, and more agents`} />
              : <KeyWordButton aria-label="More agents" title="More agents" className="panel-keys-more"><Ellipsis aria-hidden="true" /></KeyWordButton>}
          </MenuTrigger>
          <MenuContent>
            {arranging ? (
              <>
                <MenuLabel>Move to front</MenuLabel>
                {ordered.slice(1).map(agent => (
                  <MenuItem key={agent.id} onSelect={() => move(agent.id, ordered[0].id)}>{agent.name}</MenuItem>
                ))}
              </>
            ) : (
              <>
                <MenuChoices label={label} value={hidden?.id ?? ''} onValueChange={onPick}>
                  {rest.map((agent) => (
                    <MenuChoice key={agent.id} value={agent.id}>
                      <span className="flex items-center gap-[0.6667rem]">
                        <AgentKey size={22} name={agent.name} letters={agent.letters} agentId={agent.id} decorative />
                        {agent.name}
                      </span>
                    </MenuChoice>
                  ))}
                </MenuChoices>
                {rest.length > 0 && ordered.length > 1 && <MenuRule />}
                {ordered.length > 1 && <MenuItem onSelect={event => { event.preventDefault(); setArranging(true); }}>Move to front…</MenuItem>}
                {manual && <MenuItem onSelect={reset}>Recent activity</MenuItem>}
              </>
            )}
          </MenuContent>
        </Menu>
      )}
    </div>
  );
}

/** The narrowest a search in a bar gets before keys go into the menu, in design pixels. */
const SEARCH_LEAST = 180;
