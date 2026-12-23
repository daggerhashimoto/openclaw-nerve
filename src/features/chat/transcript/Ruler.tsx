import { memo, useLayoutEffect, useState, type RefObject } from 'react';
import { ArrowUp } from 'lucide-react';
import { ToolButton } from '@/components/ui/ToolButton';
import { firstVisibleIndex } from '../scrollAnchor';
import { rulerTicks, type RulerTurn } from './rulerMarks';
import { turnTitle, type Turn } from './turns';

const TITLE_LENGTH = 90;
/** Of a turn's title in the label of its tick; the whole of a long prompt would never end. */
const LABEL_LENGTH = 200;
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 2).trimEnd()}…` : text);

const likely = new WeakMap<Turn, number>();

/** What a turn that is not on the page is likely to measure: its lines, and the space around them. */
function likelyHeight(turn: Turn): number {
  let height = likely.get(turn);
  if (height === undefined) {
    height = countHeight(turn);
    likely.set(turn, height);
  }
  return height;
}

function countHeight(turn: Turn): number {
  const lines = (text: string, width: number) => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0);
  return turn.rows.reduce((sum, row) => sum + (row === turn.ask ? lines(row.rawText, 60) * 30 : row.role === 'assistant' && !row.intermediate && !row.isThinking ? lines(row.rawText, 72) * 26 : 0), 100);
}

interface RulerProps {
  /** The turns held above the page, then those on it. */
  turns: readonly Turn[];
  pinned: ReadonlySet<string>;
  scroller: RefObject<HTMLDivElement | null>;
  onGo: (turn: Turn) => void;
  /** Reads earlier messages; left out when the conversation's start is loaded. */
  onOlder?: () => void;
  loadingOlder: boolean;
}

/** While the page scrolls, the ruler follows this often: often enough to look at once, and no more. */
const FOLLOW_MS = 100;

interface Place {
  key: string;
  /** From the top of its group. */
  top: number;
  height: number;
}

/** What the turns of a group measured, for as long as the group keeps its height and its turns. */
const groupPlaces = new WeakMap<Element, { height: number; places: readonly Place[] }>();

/** Where the turns of a group stand in it. A group at rest is not laid out for that: it is as it was. */
function placesIn(group: HTMLElement, { top: start, height }: DOMRect): readonly Place[] {
  const nodes = group.querySelectorAll<HTMLElement>('[data-turn]');
  const known = groupPlaces.get(group);
  if (known && known.height === height && known.places.length === nodes.length && known.places[0]?.key === nodes[0]?.dataset.turn) return known.places;
  const places = [...nodes].map((node) => {
    const box = node.getBoundingClientRect();
    return { key: node.dataset.turn ?? '', top: box.top - start, height: box.height };
  });
  groupPlaces.set(group, { height, places });
  return places;
}

interface Measured {
  heights: ReadonlyMap<string, number>;
  here: string | null;
  room: number;
}

/**
 * Reads the page: how high each turn is, which one is being read, how much room the ruler has. The turns
 * are measured when the page changes; scrolling only looks up which of them stands at the reading line.
 */
function useMeasured(scroller: RefObject<HTMLDivElement | null>, turns: readonly Turn[]): Measured {
  const [measured, setMeasured] = useState<Measured>({ heights: new Map(), here: null, room: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;
    let places: { key: string; top: number }[] = [];
    const turnAtLine = (): string | null => {
      const { scrollTop, clientHeight, scrollHeight } = el;
      if (places.length === 0) return null;
      if (scrollHeight - scrollTop - clientHeight < 40) return places[places.length - 1].key;
      const line = scrollTop + Math.min(scrollTop, clientHeight / 3);
      // The first turn that begins below the line; the one before it is being read
      const below = firstVisibleIndex(places.length, (i) => places[i].top, line);
      return places[Math.max(0, (below < 0 ? places.length : below) - 1)].key;
    };
    const measure = () => {
      frame = 0;
      const unit = parseFloat(getComputedStyle(document.documentElement).fontSize) / 15 || 1;
      const box = el.getBoundingClientRect();
      const heights = new Map<string, number>();
      places = [...el.querySelectorAll<HTMLElement>('.turn-group')].flatMap((group) => {
        const own = group.getBoundingClientRect();
        return placesIn(group, own).map(({ key, top, height }) => {
          heights.set(key, Math.round(height / unit));
          return { key, top: own.top + top - box.top + el.scrollTop };
        });
      });
      const here = turnAtLine();
      const room = Math.max(0, Math.floor(box.height / unit) - 48);
      setMeasured((before) => (before.here === here && before.room === room && before.heights.size === heights.size
        && [...heights].every(([key, height]) => Math.abs((before.heights.get(key) ?? -99) - height) < 26) ? before : { heights, here, room }));
    };
    const plan = () => { frame ||= requestAnimationFrame(measure); };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        const here = turnAtLine();
        setMeasured((before) => (before.here === here ? before : { ...before, here }));
      }, FOLLOW_MS);
    };
    measure();
    el.addEventListener('scroll', look, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(plan);
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      el.removeEventListener('scroll', look);
      observer?.disconnect();
    };
  }, [scroller, turns]);
  return measured;
}

/** What was asked in this chat, as marks on a ruler: point at one to read it, press it to go there. */
export const Ruler = memo(function Ruler({ turns, pinned, scroller, onGo, onOlder, loadingOlder }: RulerProps) {
  const { heights, here, room } = useMeasured(scroller, turns);
  const measures: RulerTurn[] = turns.map((turn) => ({ key: turn.key, height: heights.get(turn.key) ?? likelyHeight(turn) }));
  const at = turns.findIndex((turn) => turn.key === here);
  const ticks = room > 0 ? rulerTicks(measures, at < 0 ? turns.length - 1 : at, onOlder ? room - 32 : room) : [];
  const byKey = new Map(turns.map((turn) => [turn.key, turn]));
  if (turns.length === 0) return null;

  return (
    <nav className="ruler" aria-label="What was asked in this chat">
      {onOlder && (
        <ToolButton className="ruler-older" icon={ArrowUp} label={loadingOlder ? 'Loading earlier messages' : 'Load earlier messages'} disabled={loadingOlder} onClick={onOlder} />
      )}
      {ticks.map(({ key, marks }) => {
        const turn = byKey.get(key);
        if (!turn) return null;
        const title = turnTitle(turn) || 'A reply';
        return (
          <div key={key} className="contents">
            <button type="button" className="ruler-tick" data-here={key === here || undefined} data-pinned={pinned.has(key) || undefined}
              aria-label={`Go to: ${cut(title, LABEL_LENGTH)}${pinned.has(key) ? ', pinned' : ''}`} aria-current={key === here || undefined} onClick={() => onGo(turn)}>
              <span aria-hidden="true">{cut(title, TITLE_LENGTH)}</span>
            </button>
            {Array.from({ length: marks }, (_, i) => <i key={i} aria-hidden="true" />)}
          </div>
        );
      })}
    </nav>
  );
});
